/**
 * Execute component binding plans (experimental).
 *
 * A binding plan describes how to instantiate a component's core modules and
 * which core functions its exports lift, so that a component within the plan's
 * version can run without generated bindings. Plans are produced by
 * `@bytecodealliance/jco-transpile` (ahead of time or while a component
 * streams in).
 *
 * This executor implements the Component Model semantics a plan relies on
 * (instantiation order, start functions, trap poisoning) separately from the
 * bindgen, so it may fall behind the upstream Component Model as the
 * specification changes. Generated bindings remain the reference behavior.
 */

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
        // The factory resolves to the exports, which a `then` member would make a thenable
        if (name === 'then') {
            throw new TypeError('Component export then is not supported, as it makes the exports a thenable');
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
                let result: unknown;
                try {
                    result = fn();
                } catch (error) {
                    trapped = true;
                    throw error;
                }
                // The plan claims an s32 result: a core function of another type (from
                // modules out of step with the plan) must not hand its result to the host
                if (typeof result !== 'number' || (result | 0) !== result) {
                    trapped = true;
                    throw new WebAssembly.RuntimeError(`${name} did not return an s32`);
                }
                return result;
            };
        }
        return exports;
    };
}
