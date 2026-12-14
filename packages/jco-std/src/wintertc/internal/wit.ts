/**
 * Helpers for the places where componentize-qjs differs from the WASI types `jco guest-types`
 * generates (`../generated/types/`).
 *
 * The modules that call WASI are typed against the generated types. Each helper below converts
 * between those types and what the componentize-qjs runtime actually passes, only when running
 * under componentize-qjs (which installs `globalThis.__cqjs`); elsewhere it does what the generated
 * types describe, so any toolchain that follows them works unchanged.
 *
 * Where componentize-qjs differs (componentize-qjs 0.5):
 *
 * - Futures are not thenable: the value comes from `future.read()`, and `future.drop()` releases the
 *   handle. The types say `PromiseLike<T>`.
 * - A future passed to an import must be created by the runtime, with `wit.Future(type)`, where
 *   `type` is a constant named after the WIT type. The types accept any `PromiseLike<T>`.
 * - A `stream<u8>` readable end yields `Uint8Array` chunks (and has `drop()`), and a `stream<u8>`
 *   argument takes an iterable or async iterable of `Uint8Array` chunks. The types say
 *   `AsyncIterable<number>`, one byte per item.
 * - An async import call returns a promise with a `cancel()` method that cancels the call.
 *
 * Streams are never created with `wit.Stream(…)`: a world can have several `stream<u8>` types
 * (`U8`, `U8_2`, … — for example one for `wasi:cli` and one for `wasi:http`), and passing a stream
 * of the wrong one to a function traps ("stream cannot be transferred"). Passing an async iterable
 * instead lets the runtime pick the parameter's type.
 *
 * Streams and futures can only be created and used inside an export call (task).
 */

/** A WIT future, as the generated types describe it. */
export type WitFuture<T> = PromiseLike<T> & { [Symbol.dispose]?(): void };

/** The readable end of a future under componentize-qjs. */
interface QjsFutureReadable<T> {
  read(): Promise<T>;
  drop(): void;
}

/** The writable end of a future under componentize-qjs. */
interface QjsFutureWritable<T> {
  write(value: T): Promise<boolean>;
  drop(): void;
}

/** The readable end of a `stream<u8>` under componentize-qjs. */
interface QjsByteStreamReadable {
  next(): Promise<IteratorResult<Uint8Array, undefined>>;
  drop(): void;
}

/** The componentize-qjs `wit` global (only the part these helpers use). */
interface QjsWitRuntime {
  Future: {
    <T>(type: number): { readable: unknown; writable: QjsFutureWritable<T> };
    readonly types: Record<string, number>;
  };
}

/**
 * Whether a value has a method with this name.
 *
 * @param value - The value.
 * @param name - The method name.
 * @returns Whether `value[name]` is a function.
 */
function hasMethod(value: unknown, name: string): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, name) === "function"
  );
}

/**
 * Whether a future is componentize-qjs's readable end (`read()` and `drop()`).
 *
 * @param value - The future.
 * @returns Whether it has the componentize-qjs methods.
 */
function isQjsFutureReadable<T>(value: unknown): value is QjsFutureReadable<T> {
  return hasMethod(value, "read") && hasMethod(value, "drop");
}

/**
 * Whether a `stream<u8>` is componentize-qjs's readable end (`next()` yielding chunks, and
 * `drop()`).
 *
 * @param value - The stream.
 * @returns Whether it has the componentize-qjs methods.
 */
function isQjsByteStreamReadable(value: unknown): value is QjsByteStreamReadable {
  return hasMethod(value, "next") && hasMethod(value, "drop");
}

/**
 * Pass a componentize-qjs value where the generated types expect another representation of the
 * same WIT value: `Uint8Array` chunks as a `stream<u8>`, or a runtime-created future (which isn't
 * thenable) as a future. The only place these helpers bridge the two type systems; everything
 * read back is checked at run time.
 *
 * @param value - The componentize-qjs value.
 * @returns The same value, typed as the generated types describe the WIT value.
 */
function asGeneratedType<T>(value: unknown): T {
  return value as T;
}

/**
 * Whether this code runs under componentize-qjs.
 *
 * @returns `true` when the componentize-qjs runtime is present.
 */
export function isComponentizeQjs(): boolean {
  return "__cqjs" in globalThis;
}

/**
 * The componentize-qjs `wit` global.
 *
 * @returns The runtime's factories.
 * @throws `Error` when the global is missing.
 */
function qjsWit(): QjsWitRuntime {
  const runtime = (globalThis as { wit?: QjsWitRuntime }).wit;
  if (runtime === undefined) {
    throw new Error("the componentize-qjs `wit` global is not available");
  }
  return runtime;
}

/**
 * Read a future's value.
 *
 * @param future - A future returned by an import, or passed to an export.
 * @returns Its value.
 */
export function readFuture<T>(future: WitFuture<T>): Promise<T> {
  if (isComponentizeQjs() && isQjsFutureReadable<T>(future)) {
    return future.read();
  }
  return Promise.resolve(future);
}

/**
 * Release a future without reading it. Errors (an already released handle) are ignored.
 *
 * @param future - The future.
 */
export function dropFuture<T>(future: WitFuture<T>): void {
  try {
    if (isComponentizeQjs() && isQjsFutureReadable<T>(future)) {
      future.drop();
    } else {
      // Engines without explicit resource management have no `Symbol.dispose`.
      const dispose: unknown = Reflect.get(Symbol, "dispose");
      if (typeof dispose === "symbol") {
        future[Symbol.dispose]?.();
      }
    }
  } catch {
    // Already read or released.
  }
}

/** A future created by this component, and the function that settles it. */
export class OwnFuture<T> {
  /** The future, to pass to an import. */
  readonly future: WitFuture<T>;
  readonly #settle: (value: T) => void;

  /**
   * @param future - The future.
   * @param settle - Settles it.
   */
  constructor(future: WitFuture<T>, settle: (value: T) => void) {
    this.future = future;
    this.#settle = settle;
  }

  /**
   * Settle the future. Failures (the reader went away) are ignored.
   *
   * @param value - The value.
   */
  settle(value: T): void {
    this.#settle(value);
  }
}

/**
 * Create a future to pass to an import.
 *
 * @param qjsType - Picks the componentize-qjs type constant for the future's WIT type from the
 *   names in `wit.Future.types` (for example `RESULT_VOID_WASI_HTTP_TYPES_0_3_0_ERROR_CODE` for
 *   `future<result<_, wasi:http/types.error-code>>`).
 * @param description - The WIT type, for the error message.
 * @returns The future and its settle function.
 * @throws `Error` when the component's world has no such future type.
 */
export function createFuture<T>(
  qjsType: (name: string) => boolean,
  description: string,
): OwnFuture<T> {
  if (!isComponentizeQjs()) {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return new OwnFuture<T>(promise, resolve);
  }

  const factory = qjsWit().Future;
  let type: number | undefined;
  for (const name of Object.keys(factory.types)) {
    if (qjsType(name)) {
      type = factory.types[name];
      break;
    }
  }
  if (type === undefined) {
    throw new Error(`the component's world has no ${description}`);
  }
  const { readable, writable } = factory<T>(type);
  return new OwnFuture<T>(asGeneratedType<WitFuture<T>>(readable), (value) => {
    writable.write(value).catch(() => undefined);
  });
}

/**
 * Turn byte chunks into a `stream<u8>` argument.
 *
 * @param chunks - The bytes, in chunks.
 * @returns The argument to pass.
 */
export function toByteStream(chunks: AsyncIterable<Uint8Array>): AsyncIterable<number> {
  if (isComponentizeQjs()) {
    return asGeneratedType<AsyncIterable<number>>(chunks);
  }
  return (async function* (): AsyncGenerator<number, void, undefined> {
    for await (const chunk of chunks) {
      yield* chunk;
    }
  })();
}

/** Reads a `stream<u8>` received from the host in chunks. */
export class ByteStreamReader {
  readonly #next: () => Promise<IteratorResult<Uint8Array, undefined>>;
  readonly #release: () => void;

  /**
   * @param next - Reads the next chunk.
   * @param release - Releases the stream.
   */
  constructor(next: () => Promise<IteratorResult<Uint8Array, undefined>>, release: () => void) {
    this.#next = next;
    this.#release = release;
  }

  /**
   * Read the next chunk.
   *
   * @returns The chunk, or `done` at the end.
   */
  next(): Promise<IteratorResult<Uint8Array, undefined>> {
    return this.#next();
  }

  /** Stop reading and release the stream. Errors (an already released handle) are ignored. */
  release(): void {
    try {
      this.#release();
    } catch {
      // Already released.
    }
  }
}

/**
 * Read a `stream<u8>` received from an import or an export call in chunks.
 *
 * @param stream - The stream.
 * @returns A reader.
 */
export function readByteStream(stream: AsyncIterable<number>): ByteStreamReader {
  if (isComponentizeQjs() && isQjsByteStreamReadable(stream)) {
    const qjsStream = stream;
    return new ByteStreamReader(
      () => qjsStream.next(),
      () => qjsStream.drop(),
    );
  }
  const iterator = stream[Symbol.asyncIterator]();
  return new ByteStreamReader(
    async (): Promise<IteratorResult<Uint8Array, undefined>> => {
      const result = await iterator.next();
      return result.done === true
        ? { done: true, value: undefined }
        : { done: false, value: Uint8Array.of(result.value) };
    },
    () => {
      iterator.return?.().catch(() => undefined);
    },
  );
}

/**
 * Cancel a pending async import call. Without componentize-qjs's `cancel()`, this does nothing
 * and the call runs to completion.
 *
 * @param call - The promise the import returned.
 */
export function cancelCall(call: PromiseLike<unknown>): void {
  const cancel: unknown = Reflect.get(call, "cancel");
  if (typeof cancel === "function") {
    cancel.call(call);
  }
}
