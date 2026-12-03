/**
 * Read a component as its bytes arrive, compiling each core module it embeds
 * while the rest of the component is still downloading.
 *
 * The component's sections are walked as soon as their headers are available.
 * A core module section's payload is fed to `WebAssembly.compileStreaming` as
 * its bytes arrive, so compiling a module overlaps with downloading (and
 * scanning) everything after it. All the bytes are kept as well, since
 * generating bindings needs the whole component.
 */

/** Where a component can be read from. */
export type ComponentSource =
    | Response
    | PromiseLike<Response>
    | ReadableStream<Uint8Array>
    | AsyncIterable<Uint8Array>
    | ArrayBuffer
    | ArrayBufferView;

/** A core module found in a component, and its compilation. */
export interface StreamedModule {
    /** Offset of the module's first byte (its magic number) in the component. */
    offset: number;
    /** Length of the module in bytes. */
    length: number;
    /** The module, compiled from its bytes as they arrived. */
    module: Promise<WebAssembly.Module>;
}

/** A component being read. */
export interface ComponentStream {
    /** All bytes of the component, once they have arrived. */
    bytes: Promise<Uint8Array>;
    /**
     * The core modules found so far, in the order of their sections, at any
     * nesting depth. Complete once `bytes` has resolved.
     */
    modules: StreamedModule[];
}

/** Options for {@link streamComponent}. */
export interface StreamOptions {
    /**
     * Compile a module from a response. Defaults to `WebAssembly.compileStreaming`
     * where it and `Response` exist; otherwise modules are compiled with
     * `WebAssembly.compile` once their bytes have arrived.
     */
    compileStreaming?: (response: Response) => Promise<WebAssembly.Module>;
    /**
     * Stop reading the component. The source is cancelled, and reading rejects
     * with the signal's reason.
     */
    signal?: AbortSignal;
}

const PREAMBLE_LENGTH = 8;
const MAGIC = [0x00, 0x61, 0x73, 0x6d];
const SECTION_CORE_MODULE = 1;
const SECTION_COMPONENT = 4;

/**
 * Start reading a component.
 *
 * @param source - the component's bytes, a stream of them or a response carrying them
 * @param options - how to compile core modules
 * @returns the component's bytes and its core modules, both filled in as bytes arrive
 */
export function streamComponent(source: ComponentSource, options: StreamOptions = {}): ComponentStream {
    const scanner = new Scanner(options);
    const bytes = pump(source, scanner, options.signal);
    // A rejected read rejects every module too; keep that from being unhandled
    // when the caller only awaits `bytes`.
    bytes.catch(() => {});
    return { bytes, modules: scanner.modules };
}

/** Feed every chunk of `source` to `scanner`, then return the whole component. */
async function pump(source: ComponentSource, scanner: Scanner, signal: AbortSignal | undefined): Promise<Uint8Array> {
    try {
        for await (const chunk of readChunks(source, signal)) {
            scanner.push(chunk);
        }
        return scanner.finish();
    } catch (error) {
        scanner.fail(error);
        throw error;
    }
}

/**
 * Read the chunks of a component source, in order.
 *
 * @param source - the component's bytes, a stream of them or a response carrying them
 * @param signal - stops reading, cancelling the source
 * @returns the chunks, as they arrive
 */
export async function* readChunks(source: ComponentSource, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    signal?.throwIfAborted();
    if (source instanceof ArrayBuffer) {
        yield new Uint8Array(source);
        return;
    }
    if (ArrayBuffer.isView(source)) {
        yield new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        return;
    }
    let stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> = source as AsyncIterable<Uint8Array>;
    if (isPromiseLike(source) || isResponse(source)) {
        const response = await untilAborted(Promise.resolve(source), signal);
        if (!response.ok) {
            throw new Error(`failed to fetch component: ${response.status} ${response.statusText}`);
        }
        if (!response.body) {
            yield new Uint8Array(await untilAborted(response.arrayBuffer(), signal));
            return;
        }
        stream = response.body;
    }
    if (isReadableStream(stream)) {
        yield* readStream(stream, signal);
    } else {
        yield* readIterable(stream, signal);
    }
}

/** Read a stream; aborting or stopping early cancels it. */
async function* readStream(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    const reader = stream.getReader();
    // Cancelling ends a pending read, so a stalled source stops at once
    const abort = () => void reader.cancel(signal!.reason).catch(() => {});
    signal?.addEventListener('abort', abort, { once: true });
    let finished = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            signal?.throwIfAborted();
            if (done) {
                finished = true;
                return;
            }
            yield value;
        }
    } finally {
        signal?.removeEventListener('abort', abort);
        if (!finished && !signal?.aborted) {
            void reader.cancel().catch(() => {});
        }
        reader.releaseLock();
    }
}

/** Read an async iterable; aborting stops waiting for its next chunk. */
async function* readIterable(iterable: AsyncIterable<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    if (!signal) {
        yield* iterable;
        return;
    }
    const iterator = iterable[Symbol.asyncIterator]();
    let finished = false;
    try {
        for (;;) {
            const result = await untilAborted(iterator.next(), signal);
            if (result.done) {
                finished = true;
                return;
            }
            yield result.value;
        }
    } finally {
        if (!finished) {
            void Promise.resolve(iterator.return?.()).catch(() => {});
        }
    }
}

/** Settle as `promise` does, or reject with the signal's reason once it aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) {
        return promise;
    }
    return new Promise<T>((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
    return typeof (value as ReadableStream<Uint8Array>).getReader === 'function';
}

function isPromiseLike(value: unknown): value is PromiseLike<Response> {
    return typeof (value as PromiseLike<Response>)?.then === 'function';
}

function isResponse(value: unknown): value is Response {
    return typeof Response !== 'undefined' && value instanceof Response;
}

/** A core module whose bytes are still arriving. */
interface PendingModule {
    start: number;
    end: number;
    /** Offset up to which bytes have been handed to the compiler. */
    delivered: number;
    /** Hand bytes to the compiler. */
    enqueue(bytes: Uint8Array): void;
    /** All bytes have been handed over. */
    close(): void;
    /** Reading failed. */
    error(reason: unknown): void;
}

/** Walks component sections over a growing buffer. */
class Scanner {
    readonly modules: StreamedModule[] = [];

    private buffer = new Uint8Array(64 * 1024);
    private length = 0;
    /** Offset of the next section header (or preamble) to read. */
    private position = 0;
    /** End offsets of the components being walked, outermost first. */
    private readonly ends: number[] = [];
    /** Whether a preamble is expected at `position`. */
    private expectPreamble = true;
    private readonly pending = new Set<PendingModule>();
    private readonly compileStreaming: ((response: Response) => Promise<WebAssembly.Module>) | undefined;

    constructor(options: StreamOptions) {
        this.compileStreaming =
            options.compileStreaming ??
            (typeof WebAssembly.compileStreaming === 'function' && typeof Response === 'function'
                ? (response) => WebAssembly.compileStreaming(response)
                : undefined);
    }

    /** Add a chunk and walk as far as it allows. */
    push(chunk: Uint8Array): void {
        if (chunk.byteLength === 0) {
            return;
        }
        const previous = this.length;
        this.append(chunk);
        this.deliver(previous);
        this.walk();
    }

    /** All chunks have arrived: check the component is complete and return its bytes. */
    finish(): Uint8Array {
        if (this.expectPreamble && this.position === 0) {
            throw new Error('component is empty');
        }
        if (this.position !== this.length || this.ends.length > 1 || this.expectPreamble) {
            throw new Error(`component ends unexpectedly at byte ${this.length}`);
        }
        return this.buffer.subarray(0, this.length);
    }

    /** Reading failed: fail every module still waiting for bytes. */
    fail(reason: unknown): void {
        for (const module of this.pending) {
            module.error(reason);
        }
        this.pending.clear();
    }

    private append(chunk: Uint8Array): void {
        const needed = this.length + chunk.byteLength;
        if (needed > this.buffer.byteLength) {
            let capacity = this.buffer.byteLength * 2;
            while (capacity < needed) {
                capacity *= 2;
            }
            const grown = new Uint8Array(capacity);
            grown.set(this.buffer.subarray(0, this.length));
            this.buffer = grown;
        }
        this.buffer.set(chunk, this.length);
        this.length = needed;
    }

    /** Hand the bytes from `from` onwards to the modules they belong to. */
    private deliver(from: number): void {
        for (const module of this.pending) {
            const start = Math.max(module.delivered, from, module.start);
            const end = Math.min(module.end, this.length);
            if (start < end) {
                // Copy: the compiler may detach what it is given, and the buffer grows.
                module.enqueue(this.buffer.slice(start, end));
                module.delivered = end;
            }
            if (module.delivered === module.end) {
                module.close();
                this.pending.delete(module);
            }
        }
    }

    /** Read every preamble and section header that has fully arrived. */
    private walk(): void {
        for (;;) {
            const end = this.ends.at(-1);
            if (!this.expectPreamble && end !== undefined && this.position === end) {
                this.ends.pop();
                continue;
            }
            if (this.expectPreamble) {
                if (this.length - this.position < PREAMBLE_LENGTH) {
                    return;
                }
                this.readPreamble();
                continue;
            }
            if (this.position >= this.length) {
                return;
            }
            const header = this.readSectionHeader();
            if (!header) {
                return;
            }
            const { id, payload, size } = header;
            if (end !== undefined && payload + size > end) {
                throw new Error(`section at byte ${this.position} runs past the end of its component`);
            }
            if (id === SECTION_CORE_MODULE) {
                this.startModule(payload, size);
                this.position = payload + size;
            } else if (id === SECTION_COMPONENT) {
                this.ends.push(payload + size);
                this.position = payload;
                this.expectPreamble = true;
            } else {
                this.position = payload + size;
            }
            if (this.position > this.length) {
                // The rest of this section has not arrived; nothing after it can be read yet.
                return;
            }
        }
    }

    private readPreamble(): void {
        const at = this.position;
        const header = this.buffer.subarray(at, at + PREAMBLE_LENGTH);
        if (!MAGIC.every((byte, index) => header[index] === byte)) {
            throw new Error(`not a WebAssembly binary (at byte ${at})`);
        }
        // A component has layer 1; a core module has layer 0, version 1
        if (header[6] !== 0x01 || header[7] !== 0x00) {
            throw new Error(
                at === 0
                    ? 'input is a WebAssembly core module, not a component'
                    : `nested component at byte ${at} has an unsupported layer`,
            );
        }
        if (this.ends.length === 0) {
            // The outermost component ends with the input
            this.ends.push(Number.POSITIVE_INFINITY);
        }
        this.position += PREAMBLE_LENGTH;
        this.expectPreamble = false;
    }

    /** Read a section id and size; undefined until all of the header has arrived. */
    private readSectionHeader(): { id: number; payload: number; size: number } | undefined {
        let cursor = this.position;
        const id = this.buffer[cursor++]!;
        let size = 0;
        let shift = 0;
        for (;;) {
            if (cursor >= this.length) {
                return undefined;
            }
            const byte = this.buffer[cursor++]!;
            size += (byte & 0x7f) * 2 ** shift;
            if ((byte & 0x80) === 0) {
                break;
            }
            shift += 7;
            if (shift > 28) {
                throw new Error(`section size at byte ${this.position} is not a u32`);
            }
        }
        return { id, payload: cursor, size };
    }

    /** Begin compiling a core module whose bytes are `[start, start + size)`. */
    private startModule(start: number, size: number): void {
        const end = start + size;
        let pending: PendingModule;
        let module: Promise<WebAssembly.Module>;
        const compileStreaming = this.compileStreaming;

        if (compileStreaming) {
            let controller!: ReadableStreamDefaultController<Uint8Array>;
            const body = new ReadableStream<Uint8Array>({
                start(streamController) {
                    controller = streamController;
                },
            });
            pending = {
                start,
                end,
                delivered: start,
                enqueue: (bytes) => controller.enqueue(bytes),
                close: () => controller.close(),
                error: (reason) => controller.error(reason),
            };
            module = compileStreaming(
                new Response(body, {
                    headers: { 'content-type': 'application/wasm', 'content-length': String(size) },
                }),
            );
        } else {
            const parts: Uint8Array[] = [];
            let settle!: (bytes: Uint8Array) => void;
            let reject!: (reason: unknown) => void;
            const complete = new Promise<Uint8Array>((resolve, fail) => {
                settle = resolve;
                reject = fail;
            });
            pending = {
                start,
                end,
                delivered: start,
                enqueue: (bytes) => parts.push(bytes),
                close: () => settle(concat(parts, size)),
                error: reject,
            };
            module = complete.then((bytes) => WebAssembly.compile(bytes as BufferSource));
        }

        // Observed by the caller when it needs the module; avoid an unhandled
        // rejection for modules it never asks for.
        module.catch(() => {});
        this.modules.push({ offset: start, length: size, module });
        this.pending.add(pending);
        this.deliver(start);
    }
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
    }
    return bytes;
}
