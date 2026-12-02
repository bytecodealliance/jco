interface CoreExport {
    readonly instance: number;
    readonly name: string;
}

/** A compiler-produced plan paired with the exact core modules it was built from. */
export interface BindingPlan {
    readonly version: 1;
    readonly modules: readonly string[];
    readonly instances: readonly {
        readonly module: number;
        /** Core export supplying each import, in the binary's import order. */
        readonly args: readonly CoreExport[];
    }[];
    /** Synchronous, parameterless lifts returning s32, keyed by component export name. */
    readonly liftS32: readonly { readonly name: string; readonly source: CoreExport }[];
}

type ComponentExports = Record<string, () => number>;

/** Resolve a core export only in the prefix of instances already available at this step. */
function requireExport(
    source: CoreExport,
    instances: readonly Map<string, WebAssembly.ImportExportKind>[],
    kind: WebAssembly.ImportExportKind,
): void {
    if (!Number.isSafeInteger(source.instance) || instances[source.instance]?.get(source.name) !== kind) {
        throw new TypeError(`Expected ${kind} export "${source.name}" from prior core instance ${source.instance}`);
    }
}

/**
 * Load core modules concurrently and resolve the links before running any guest start functions.
 * The loader can supply cached modules or promises from WebAssembly.compileStreaming.
 * Each call to the returned factory instantiates the cores in plan order with fresh state.
 */
export async function prepareBindingPlan(
    plan: BindingPlan,
    loadModule: (name: string) => WebAssembly.Module | Promise<WebAssembly.Module>,
): Promise<() => Promise<ComponentExports>> {
    if (plan.version !== 1) {
        throw new TypeError(`Unsupported binding plan version ${plan.version}`);
    }
    const { modules, instances, liftS32 } = structuredClone(plan);
    const compiled = await Promise.all(modules.map(async (name) => loadModule(name)));
    const descriptors = compiled.map((core) => ({
        core,
        imports: WebAssembly.Module.imports(core),
        exports: new Map(WebAssembly.Module.exports(core).map(({ name, kind }) => [name, kind])),
    }));
    const available: Map<string, WebAssembly.ImportExportKind>[] = [];

    const steps = instances.map(({ module, args }) => {
        const descriptor = descriptors[module];
        if (!Number.isSafeInteger(module) || !descriptor) {
            throw new TypeError(`Unknown core module ${module}`);
        }
        const { core, imports } = descriptor;
        if (imports.length !== args.length) {
            throw new TypeError(`Wrong core import count for ${modules[module]}`);
        }

        const seen = new Map<string, Set<string>>();
        const bindings = imports.map(({ module: namespace, name, kind }, index) => {
            const source = args[index];
            requireExport(source, available, kind);
            const names = seen.get(namespace) ?? new Set<string>();
            if (names.has(name)) {
                throw new TypeError(`Duplicate core import ${namespace}.${name}`);
            }
            names.add(name);
            seen.set(namespace, names);
            return { namespace, name, source };
        });
        available.push(descriptor.exports);
        return { core, bindings };
    });
    const names = new Set<string>();
    for (const { name, source } of liftS32) {
        if (names.has(name)) {
            throw new TypeError(`Duplicate component export ${name}`);
        }
        names.add(name);
        requireExport(source, available, 'function');
    }

    return async () => {
        const coreInstances: WebAssembly.Instance[] = [];
        for (const { core, bindings } of steps) {
            const imports: WebAssembly.Imports = Object.create(null);
            for (const { namespace, name, source } of bindings) {
                const group = (imports[namespace] ??= Object.create(null));
                group[name] = coreInstances[source.instance].exports[source.name];
            }
            coreInstances.push(await WebAssembly.instantiate(core, imports));
        }

        const exports: ComponentExports = Object.create(null);
        let trapped = false;
        for (const { name, source } of liftS32) {
            const fn = coreInstances[source.instance].exports[source.name];
            if (typeof fn !== 'function') {
                throw new TypeError(`Expected a callable core export for ${name}`);
            }
            exports[name] = () => {
                if (trapped) {
                    throw new WebAssembly.RuntimeError('component instance has trapped');
                }
                try {
                    return fn();
                } catch (error) {
                    trapped = true;
                    throw error;
                }
            };
        }
        return exports;
    };
}

/** The decoder resource exported by local:js-component-bindgen/binding-plan. */
export interface BindingPlanDecoder {
    push(bytes: Uint8Array): readonly { offset: bigint; length: number; name: string }[];
    finish(): Omit<BindingPlan, 'version'> & { version: number };
    [Symbol.dispose](): void;
}

interface StreamingOptions {
    signal?: AbortSignal;
    compileStreaming?: typeof WebAssembly.compileStreaming;
}

/**
 * Prepare an untranspiled component using a fresh WIT decoder session.
 * Input windows belong to exactly one reader. A core compiler receives its section through
 * a backpressured stream, while the decoder continues validating the component.
 */
export async function prepareStreamingBindingPlan(
    source: ReadableStream<Uint8Array> | Response | Promise<Response>,
    createDecoder: () => BindingPlanDecoder,
    options: StreamingOptions = {},
): Promise<() => Promise<ComponentExports>> {
    const input = await source;
    if ('body' in input && (!input.ok || !input.body)) {
        throw new Error(`Cannot read component response (${input.status})`);
    }
    const stream = 'body' in input ? input.body! : input;
    const reader = stream.getReader();
    const compiled = new Map<string, Promise<WebAssembly.Module>>();
    const compile = options.compileStreaming ?? WebAssembly.compileStreaming;
    let decoder: BindingPlanDecoder | undefined;
    let active: { writer: WritableStreamDefaultWriter<Uint8Array>; end: number } | undefined;
    let failure: { reason: unknown } | undefined;

    function cancel(reason: unknown) {
        if (failure) {
            return;
        }
        failure = { reason };
        void reader.cancel(reason).catch(() => {});
        if (active) {
            void active.writer.abort(reason).catch(() => {});
        }
    }
    function checkFailure() {
        if (failure) {
            throw failure.reason;
        }
    }
    const abort = () => cancel(options.signal?.reason);

    // Slice large transport chunks so a late section in a single read cannot delay
    // submission of an earlier core until the entire response has been decoded.
    let offset = 0;
    async function consume(bytes: Uint8Array) {
        const chunkStart = offset;
        const end = chunkStart + bytes.length;
        const ranges = decoder!.push(bytes);
        async function writeUntil(limit: number) {
            if (!active) {
                return;
            }
            const stop = Math.min(limit, active.end);
            if (stop > offset) {
                await active.writer.write(bytes.subarray(offset - chunkStart, stop - chunkStart));
            }
            offset = stop;
            if (stop === active.end) {
                await active.writer.close();
                active = undefined;
            }
        }
        for (const range of ranges) {
            const start = Number(range.offset);
            await writeUntil(start);
            if (!Number.isSafeInteger(start) || start < offset || start > end || active || compiled.has(range.name)) {
                throw new Error('Inconsistent core module range');
            }
            offset = start;
            const pipe = new TransformStream<Uint8Array, Uint8Array>();
            active = { writer: pipe.writable.getWriter(), end: start + range.length };
            const response = new Response(pipe.readable, { headers: { 'Content-Type': 'application/wasm' } });
            const promise = compile(response);
            promise.catch(cancel);
            compiled.set(range.name, promise);
        }
        await writeUntil(end);
        offset = end;
    }

    try {
        options.signal?.addEventListener('abort', abort, { once: true });
        options.signal?.throwIfAborted();
        decoder = createDecoder();
        for (;;) {
            const { value, done } = await reader.read();
            checkFailure();
            if (done) {
                break;
            }
            for (let pos = 0; pos < value.length; pos += 65536) {
                await consume(value.subarray(pos, pos + 65536));
                checkFailure();
            }
        }
        const plan = decoder.finish();
        if (active || plan.modules.length !== compiled.size) {
            throw new Error('Incomplete core modules');
        }
        if (plan.version !== 1) {
            throw new Error(`Unsupported binding plan version ${plan.version}`);
        }
        const factory = await prepareBindingPlan({ ...plan, version: 1 }, (name) => {
            const module = compiled.get(name);
            if (!module) {
                throw new Error(`Missing streamed module ${name}`);
            }
            return module;
        });
        options.signal?.throwIfAborted();
        return factory;
    } catch (error) {
        cancel(error);
        throw failure?.reason ?? error;
    } finally {
        options.signal?.removeEventListener('abort', abort);
        reader.releaseLock();
        if (decoder) {
            decoder[Symbol.dispose || (Symbol.for('dispose') as typeof Symbol.dispose)]();
        }
    }
}
