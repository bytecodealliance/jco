import { instantiate, type ImportObject } from '../vendor/js-component-bindgen-component-instantiation.js';
import type * as Bindgen from '../vendor/js-component-bindgen-component.js';
import { compileCoreModule as compileUrl, createToolImports } from './tool-imports.js';

export type * from '../vendor/js-component-bindgen-component.js';

type Component = Awaited<ReturnType<typeof instantiate>>;

const modules = new Map<string, WebAssembly.Module | Promise<WebAssembly.Module>>();
const imports = createToolImports<ImportObject>();
let component: Component | undefined;

// Written out, as a bundler only follows a URL that is one literal.
const CORE_MODULES = new Map([
    [
        'js-component-bindgen-component.core.wasm',
        new URL('../vendor/js-component-bindgen-component.core.wasm', import.meta.url),
    ],
    [
        'js-component-bindgen-component.core2.wasm',
        new URL('../vendor/js-component-bindgen-component.core2.wasm', import.meta.url),
    ],
    [
        'js-component-bindgen-component.core3.wasm',
        new URL('../vendor/js-component-bindgen-component.core3.wasm', import.meta.url),
    ],
    [
        'js-component-bindgen-component.core4.wasm',
        new URL('../vendor/js-component-bindgen-component.core4.wasm', import.meta.url),
    ],
]);

async function compileCoreModule(path: string): Promise<WebAssembly.Module> {
    const url = CORE_MODULES.get(path);
    if (!url) {
        throw new Error(`unknown core module [${path}]`);
    }
    return compileUrl(url);
}

function loadCoreModule(path: string): WebAssembly.Module | Promise<WebAssembly.Module> {
    let module = modules.get(path);
    if (!module) {
        module = compileCoreModule(path).then((compiled) => {
            modules.set(path, compiled);
            return compiled;
        });
        modules.set(path, module);
    }
    return module;
}

async function initialize(): Promise<void> {
    component = await instantiate(loadCoreModule, imports);
}

/** Await this live promise before using the synchronous component exports. */
export let $init: Promise<void> = initialize();

/** Run an operation after the current initialization, including any recovery. */
export async function callBindgen<T>(run: () => T): Promise<T> {
    for (;;) {
        const init = $init;
        await init;
        // Another queued call may have trapped since this await was scheduled.
        if (init === $init) {
            return run();
        }
    }
}

function call<T>(run: (instance: Component) => T): T {
    if (!component) {
        throw new Error('bindgen component is not initialized: await $init before calling its exports');
    }
    try {
        return run(component);
    } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
            // A trap permanently poisons a component instance. Drop all references
            // to its exports and memory so the next call can use a fresh instance.
            component = undefined;
            $init = initialize();
            // Recovery can fail even if the caller makes no further requests.
            // Keep its rejection observable through $init without an unhandled rejection.
            $init.catch(() => {});
        }
        throw error;
    }
}

/**
 * Generate the bindings of a component, returning the files that are unchanged
 * ranges of `component`, such as the core modules it embeds, as those ranges in
 * `inputFiles` rather than in `files`.
 *
 * @param component - Component binary or WAT (whose output has no `inputFiles`)
 * @param options - Bindgen options
 * @returns The generated files, input files, imports, exports and diagnostics
 */
export function generateWithInputFiles(component: Uint8Array, options: Bindgen.GenerateOptions): Bindgen.Transpiled {
    return call((instance) => instance.generate(component, options));
}

/** The output of {@link generate}, with every generated file in `files`. */
export type Generated = Omit<Bindgen.Transpiled, 'inputFiles'>;

/**
 * Generate the bindings of a component.
 *
 * The bindgen returns core modules it emits unchanged as ranges of `component`
 * rather than as bytes, as a component cannot return a list of 2^28 bytes or
 * more. Copy each from `component` into `files`, in name order.
 *
 * @param component - Component binary or WAT
 * @param options - Bindgen options
 * @returns The generated files, imports, exports and diagnostics
 */
export function generate(component: Uint8Array, options: Bindgen.GenerateOptions): Generated {
    const { inputFiles, ...generated } = generateWithInputFiles(component, options);
    if (inputFiles.length === 0) {
        return generated;
    }

    // View the input as the bindgen's lowering of a `list<u8>` does
    const input = new Uint8Array(component.buffer || component, component.byteOffset, component.byteLength);
    const files = [...generated.files];
    for (const [name, { offset, length }] of inputFiles) {
        files.push([name, input.slice(offset, offset + length)]);
    }
    files.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return { ...generated, files };
}

export const generateTypes: typeof Bindgen.generateTypes = (...args) =>
    call((instance) => instance.generateTypes(...args));
export const unpackWit: typeof Bindgen.unpackWit = (...args) => call((instance) => instance.unpackWit(...args));
export const scripts: typeof Bindgen.scripts = {
    createWorld: (...args) => call((instance) => instance.scripts.createWorld(...args)),
    createComponent: (...args) => call((instance) => instance.scripts.createComponent(...args)),
};
