import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { extname, basename, resolve } from 'node:path';

import { minify } from 'oxc-minify';

import { callBindgen, generate } from './component.js';
import type {
    AsyncMode as WITAsyncMode,
    InstantiationMode as WITInstantiationMode,
} from '../vendor/js-component-bindgen-component.js';

import { $init as $initWasmToolsComponent, tools } from './wasm-tools-component.js';
const { componentEmbed, componentNew } = tools;

import { runOptimizeComponent, type OptimizeOptions } from './opt.js';
import { isWindows } from './common.js';
import { ASYNC_WASI_IMPORTS, ASYNC_WASI_EXPORTS } from './constants.js';
import { generateASMJS } from './asm.js';

/** Instantiation mode for a transpiled component */
export type InstantiationMode = 'async' | 'sync';

/** Async mode for the component (i.e. whether to use JSPI) */
export type AsyncMode = 'sync' | 'jspi';

/** Options for transpilation */
export interface TranspilationOptions {
    /** Name of the component */
    name?: string;

    /**
     * Instantiation mode
     *
     * This determines whether importing the module instantiates it or not,
     * which influeces whether imports can be supplied dynamically at instantiation
     * time or not.
     */
    instantiation?: InstantiationMode | WITInstantiationMode;

    /** How to import bindings */
    importBindings?: 'js' | 'optimized' | 'hybrid' | 'direct-optimized';

    /**
     * Mapping of imports that will be used for transpilation
     *
     * ```
     * map: {
     *     'wasi:cli/*': '@bytecodealliance/preview2-shim/cli#*',
     *     ...
     * }
     * ```
     */
    map?: Record<string, string>;

    /** Asynchronous mode to use */
    asyncMode?: AsyncMode | WITAsyncMode;

    /**
     * Imports that should be treated as asynchronous *host side* functions
     *
     * This option works in conjunction with `asyncMode` set to `'jspi'`
     */
    asyncImports?: string[];

    /**
     * Exports that should be treated as asynchronous Wasm functions to the Host that
     * calls them.
     *
     * This option works in conjunction with `asyncMode` set to `'jspi'`
     */
    asyncExports?: string[];

    /**
     * WASI imports that should be marked as asynchronous
     *
     * @see: `asyncImports`
     */
    asyncWasiImports?: string[];

    /**
     * WASI exports that should be marked as asynchronous
     *
     * @see: `asyncExports`
     */
    asyncWasiExports?: string[];

    /** Whether the valid lifting optimization should be performed */
    validLiftingOptimization?: boolean;

    /** Enable/disable tracing for debug purposes */
    tracing?: boolean;

    /** Emit optional invocation handles for observing guest execution completion. */
    callTracking?: boolean;

    /** Throw top-level result error payloads directly instead of wrapping them in ComponentError */
    noComponentErrorWrapping?: boolean;

    /** Enable/disable NodeJS compat */
    nodejsCompat?: boolean;

    /** Enable/disable Top Level Await ("TLA") compat */
    tlaCompat?: boolean;

    /** Cutoff of base64 content in the binary */
    base64Cutoff?: number;

    /**
     * Whether to generate the code for ASM.js, with a separate instantiate function
     *
     * @see `generateASMJS()`
     */
    js?: boolean;

    /** Whether to perform minification of the JS */
    minify?: boolean;

    /** Ask supporting browsers to compile the entry module's functions when loading it. */
    eagerCompile?: boolean;

    /** Whether to optimize the WebAssembly binary with wasm-opt */
    optimize?: boolean;

    /** Arguments to wasm-opt */
    optimizeOptions?: OptimizeOptions;

    /** Whether to use namespaced exports */
    namespacedExports?: boolean;

    /** Output directory */
    outDir?: string;

    /**
     * Whether to emit the adapters between composed components with Wasm multi-memory
     *
     * Calls between components are several times faster with it, and the output only
     * runs on engines that support multi-memory. Adapters are rewritten to use a single
     * memory by default.
     */
    multiMemory?: boolean;

    /** Whether bindgen may emit Wasm exception references (`exnref`) */
    bindgenEnableWasmExnref?: boolean;

    /** Whether to enable WebIDL imports */
    experimentalIdlImports?: boolean;

    /** Whether to shim WASI imports */
    wasiShim?: boolean;

    /** Whether to emit Typescript declaration files */
    emitTypescriptDeclarations?: boolean;

    /** Whether to create a stub */
    stub?: boolean;

    /** Whether to run bindgen in strict mode */
    strict?: boolean;

    /**
     * Skip validating utf8 strings that are copied between components which both use utf8
     *
     * Strings are validated by default, as the canonical ABI requires.
     */
    perfStringsSkipCopyUtf8Validation?: boolean;

    /**
     * Skip validating utf16 strings that are copied between components which both use utf16
     *
     * Strings are validated by default, as the canonical ABI requires.
     */
    perfStringsSkipCopyUtf16Validation?: boolean;

    /**
     * Call synchronous exports and imports without creating a task for each call
     *
     * On by default; set it to `false` to create a task for every call.
     *
     * Applies only to a component in which that cannot be observed: one component instance,
     * with no asynchronous function, lift or lower, no stream, future or error context, no
     * JSPI import or export, no built-in other than those of resources, and neither call
     * tracking, asm.js output nor optimized import bindings. Other components are generated
     * as without the option.
     *
     * Traps, stopped instances, `may_leave`, borrowed handles and post-return functions are
     * handled as they are by default.
     */
    perfSyncFastPath?: boolean;

    /** Optional experimental runtime package or directory base. Imports runtime and intrinsics/* subpaths; directory/URL bases use .js files. */
    cmRuntimeEsModule?: string;
    /** The selected external checked provider implements intrinsics/sync. Implicit for the standard package. */
    cmRuntimeSyncImports?: boolean;
    /** Emit direct calls to the matching runtime, or use baseline named API-v1 operations. */
    cmRuntimeTarget?: 'current' | 'compatible';

    /**
     * Which removable statements the Component Model runtime bundled into the bindings keeps.
     *
     * - `checked` (default): diagnostics are removed.
     * - `debug`: diagnostics are kept, and logged when `JCO_DEBUG` is set or an instance is
     *   created with the `debug` option.
     *
     * Assertions, canonical ABI traps and validation of guest and host values are kept by both.
     * Bindings that import a runtime (`cmRuntimeEsModule`) take what that runtime was built with.
     */
    runtimeProfile?: 'checked' | 'debug';

    /** Represent WIT flags as bigint values instead of objects of booleans */
    flagsAsBigInt?: boolean;

    /** Inline WIT variant cases instead of generating a named interface for each case */
    variantsInlineCases?: boolean;

    /**
     * Generate namespace objects for WIT flags, enums, and variants.
     * Implies `flagsAsBigInt` and conflicts with `variantsInlineCases`.
     */
    useNamespaceObjects?: boolean;

    /** Represent WIT enum values as SCREAMING_SNAKE_CASE strings */
    enumValuesScreamingSnakeCase?: boolean;

    /**
     * Declare the `val` of a WIT `result` arm that has no payload as optional,
     * so that `{ tag: 'ok' }` is a complete `result<_, E>` value.
     *
     * The `Result<T, E>` helper type is then a conditional type, which generic code
     * over `Result<T, E>` cannot narrow by its tag.
     */
    optionalResultPayloads?: boolean;

    /** Require nominal resource identities. Implies separateInterfaceTypes. Defaults to true. */
    nominalResources?: boolean;

    /** Allow synchronous host async returns. Implies separateInterfaceTypes. Defaults to true. */
    asyncImportsMayReturnSync?: boolean;

    /** Export named result error classes. Implies separateInterfaceTypes. Defaults to true. */
    typedErrorClasses?: boolean;

    /** Generate separate import/export declarations. Other direction-specific options imply this. Defaults to true. */
    separateInterfaceTypes?: boolean;
}

interface TranspilationResult {
    files: Record<string, Uint8Array>;
    imports: string[];
    exports: [string, 'function' | 'instance'][];
    /**
     * Why the sync fast path is not used, set only when `perfSyncFastPath` was not disabled
     * and the component is not eligible. Logged when `JCO_DEBUG` is set.
     */
    syncFastPathBlocker?: string;
    /**
     * Why instantiating the bindings needs JavaScript Promise Integration
     * (`WebAssembly.Suspending`), naming the first builtin found that does. The
     * bindings then fail to instantiate on an engine without it, whatever `asyncMode` is.
     */
    jspiRequirement?: string;
}

const SUPPORTED_P3_VERSIONS = ['0.3.0-rc-2026-03-15', '0.3.0'];

/**
 * Transpile a provided WebAssembly component to an ES module
 * that can be run in JS environments
 *
 * @param componentPath
 * @param [opts]
 * @returns A `Promise` that resolves to the result (generated files, etc) of the transpilation
 */
export async function transpile(componentPath: string, opts: TranspilationOptions = {}): Promise<TranspilationResult> {
    if (opts.map && Array.isArray(opts.map)) {
        throw new Error('opts.map must be an object, not an array');
    }

    let component: Uint8Array;
    if (opts?.stub) {
        try {
            await $initWasmToolsComponent;
            component = componentNew(
                componentEmbed({
                    dummy: true,
                    witPath: (isWindows ? '//?/' : '') + resolve(componentPath),
                }),
                [],
            );
        } catch (err) {
            console.error('failed to run component new:', err);
            throw err;
        }
    } else {
        component = await readFile(componentPath);
    }

    if (!opts?.name) {
        opts.name = basename(componentPath.slice(0, -extname(componentPath).length || Infinity));
    }

    if (opts?.asyncWasiImports) {
        opts.asyncImports = ASYNC_WASI_IMPORTS.concat(opts.asyncImports || []);
    }

    if (opts?.asyncWasiExports) {
        opts.asyncExports = ASYNC_WASI_EXPORTS.concat(opts.asyncExports || []);
    }

    return await transpileBytes(component, opts);
}

/**
 * Perform transpilation, using the transpiled js-component-bindgen Rust crate.
 *
 * @param component - component bytes
 * @param [opts] - transpilation options
 * @returns A `Promise` that resolves to the results of transpilation
 */
export async function transpileBytes(
    component: Uint8Array,
    opts: TranspilationOptions = {},
): Promise<TranspilationResult> {
    // If we specified an instantiation mode, we should disable WASI shimming
    // as the user must supply their own imports at instantiation time
    if (opts.instantiation) {
        opts.wasiShim = false;
    }

    // Perform optimization if specified
    if (opts.optimize) {
        // TODO: progress indication
        const optResult = await runOptimizeComponent(component, opts.optimizeOptions);
        component = optResult.component;
    }

    // If WASI shimming has not been explicitly disabled set up shims
    if (opts.wasiShim !== false) {
        const shims = {
            'wasi:cli/*': '@bytecodealliance/preview2-shim/cli#*',
            'wasi:clocks/*': '@bytecodealliance/preview2-shim/clocks#*',
            'wasi:filesystem/*': '@bytecodealliance/preview2-shim/filesystem#*',
            'wasi:http/*': '@bytecodealliance/preview2-shim/http#*',
            'wasi:io/*': '@bytecodealliance/preview2-shim/io#*',
            'wasi:random/*': '@bytecodealliance/preview2-shim/random#*',
            'wasi:sockets/*': '@bytecodealliance/preview2-shim/sockets#*',
        };

        // To avoid breaking compatibility with earlier version of p3 (including draft versions),
        // we over-populate the map with references to the *current* preview3-shim that has been
        // imported.
        //
        // This implicitly upgrades versions of P3 in use (a component that asks for 0.3.0 will get 0.3.1 if that
        // is the current version in preview3-shim0, but that should be acceptable as p3 should not have breaking
        // changes going forward.
        //
        for (const version of SUPPORTED_P3_VERSIONS) {
            Object.assign(shims, {
                [`wasi:cli/*@${version}`]: '@bytecodealliance/preview3-shim/cli#*',
                [`wasi:clocks/*@${version}`]: '@bytecodealliance/preview3-shim/clocks#*',
                [`wasi:filesystem/*@${version}`]: '@bytecodealliance/preview3-shim/filesystem#*',
                [`wasi:http/*@${version}`]: '@bytecodealliance/preview3-shim/http#*',
                [`wasi:random/*@${version}`]: '@bytecodealliance/preview3-shim/random#*',
                [`wasi:sockets/*@${version}`]: '@bytecodealliance/preview3-shim/sockets#*',
            });
        }

        opts.map = Object.assign(shims, opts.map || {});
    }

    // Determine the kind of instantiation that should be used (sync/async)
    let instantiation: WITInstantiationMode | undefined = undefined;
    if (opts.instantiation) {
        if (typeof opts.instantiation === 'string') {
            if (opts.instantiation !== 'sync' && opts.instantiation !== 'async') {
                throw new Error(`invalid/unrecognized instantiation mode [${opts.instantiation}]`);
            }
            instantiation = { tag: opts.instantiation };
        } else if (typeof opts.instantiation === 'object') {
            instantiation = opts.instantiation;
        } else {
            throw new Error('invalid instantiation configuration value');
        }
    } else if (opts.js) {
        // Otherwise, if `--js` is present, an `instantiate` function is required.
        instantiation = { tag: 'async' };
    }

    // Determine the async mode that should be used
    // (i.e. determining whether JSPI should be used)
    let asyncMode: WITAsyncMode | undefined = undefined;
    if (opts.asyncMode === 'jspi') {
        asyncMode = {
            tag: 'jspi',
            val: {
                imports: opts.asyncImports || [],
                exports: opts.asyncExports || [],
            },
        };
    }

    // Build the options for calling into the js-component-bindgen's `generate()` export
    const generateOpts = {
        name: opts.name ?? 'component',
        map: Object.entries(opts.map ?? {}),
        instantiation,
        asyncMode,
        importBindings: opts.importBindings ? { tag: opts.importBindings } : undefined,
        validLiftingOptimization: opts.validLiftingOptimization ?? false,
        tracing: opts.tracing ?? false,
        callTracking: opts.callTracking ?? false,
        noComponentErrorWrapping: opts.noComponentErrorWrapping ?? true,
        noNodejsCompat: opts.nodejsCompat === false,
        noTypescript: opts.emitTypescriptDeclarations === false,
        tlaCompat: opts.tlaCompat ?? false,
        base64Cutoff: opts.js ? 0 : (opts.base64Cutoff ?? 5000),
        noNamespacedExports: opts.namespacedExports === false,
        multiMemory: opts.multiMemory === true,
        bindgenEnableWasmExnref: opts.bindgenEnableWasmExnref === true,
        strict: opts.strict === true,
        perfStringsSkipCopyUtf8Validation: opts.perfStringsSkipCopyUtf8Validation === true,
        perfStringsSkipCopyUtf16Validation: opts.perfStringsSkipCopyUtf16Validation === true,
        perfSyncFastPath: opts.perfSyncFastPath !== false,
        cmRuntimeEsModule: opts.cmRuntimeEsModule,
        cmRuntimeSyncImports: opts.cmRuntimeSyncImports,
        cmRuntimeTarget: opts.cmRuntimeTarget,
        runtimeProfile: opts.runtimeProfile,
        flagsAsBigint: opts.flagsAsBigInt === true,
        variantsInlineCases: opts.variantsInlineCases === true,
        useNamespaceObjects: opts.useNamespaceObjects === true,
        enumValuesScreamingSnakeCase: opts.enumValuesScreamingSnakeCase === true,
        optionalResultPayloads: opts.optionalResultPayloads === true,
        nominalResources: opts.nominalResources !== false,
        asyncImportsMayReturnSync: opts.asyncImportsMayReturnSync !== false,
        typedErrorClasses: opts.typedErrorClasses !== false,
        separateInterfaceTypes: opts.separateInterfaceTypes !== false,

        idlImports: opts.experimentalIdlImports === true,
        asmjs: opts.js === true,
        // Lets hosts that forbid runtime Wasm compilation (ex. Cloudflare Workers) precompile
        // the trampolines; asm.js output converts core Wasm to JS, so it keeps them inline.
        emitConditionalSuspendingWasm: instantiation !== undefined && opts.js !== true,
    };

    // Generate the component
    const generated = await callBindgen(() => generate(component, generateOpts));
    const imports = generated.imports;
    const exports = generated.exports;
    const syncFastPathBlocker = generated.syncFastPathBlocker;
    const jspiRequirement = generated.jspiRequirement;
    if (syncFastPathBlocker !== undefined && process.env.JCO_DEBUG) {
        console.debug(
            `component [${generateOpts.name}] does not use the sync fast path (perfSyncFastPath): ${syncFastPathBlocker}`,
        );
    }

    // Determine the output directory & paths
    let outDir = (opts.outDir ?? '').replace(/\\/g, '/');
    if (!outDir.endsWith('/') && outDir !== '') {
        outDir += '/';
    }
    const files: [string, Uint8Array][] = generated.files.map(([name, source]) => [`${outDir}${name}`, source]);

    // Find JS files
    const jsFile = files.find(([name]) => {
        if (typeof name !== 'string') {
            throw new Error('unexpected name value');
        }
        return name.endsWith('.js');
    });
    if (!jsFile) {
        throw new Error('failed to find generated JS module');
    }

    // Generate ASM.js from the JS files if configured
    if (opts.js && jsFile) {
        // TODO: progress report about to start (could take a while...)
        if (!instantiation) {
            throw new Error('missing required instantiation for jS');
        }
        jsFile[1] = Buffer.from(
            await generateASMJS({
                opts,
                inputJS: jsFile[1],
                files,
                instantiation,
                imports,
                exports,
            }),
        );
        // TODO: stop spinner
    }

    // Perform minification if configured
    if (opts.minify && jsFile) {
        // The standard checked package exports an empty logger. Drop labeled calls
        // before Oxc discards their labels, including the work to build log arguments.
        // A custom provider can log, and asm.js includes code from the guest itself.
        const stripCheckedDiagnostics =
            !opts.js &&
            opts.cmRuntimeEsModule?.replace(/\/$/, '') === '@bytecodealliance/jco-cm-runtime' &&
            opts.runtimeProfile !== 'debug';
        const minified = await minify('component.js', Buffer.from(jsFile[1]).toString('utf8'), {
            module: true,
            compress: {
                target: 'es2019',
                dropLabels: stripCheckedDiagnostics ? ['DEBUG'] : [],
            },
            mangle: {
                keepNames: true,
            },
        });
        if (minified.errors.length) {
            throw new Error(
                `Failed to minify generated JavaScript: ${minified.errors.map((error) => error.message).join('\n')}`,
            );
        }
        jsFile[1] = new TextEncoder().encode(minified.code);
    }

    if (opts.eagerCompile) {
        // A file-wide compile hint must precede every token and survive minification.
        const hint = new TextEncoder().encode('//# allFunctionsCalledOnLoad\n');
        const hinted = new Uint8Array(hint.length + jsFile[1].length);
        hinted.set(hint);
        hinted.set(jsFile[1], hint.length);
        jsFile[1] = hinted;
    }

    return {
        files: Object.fromEntries(files),
        imports,
        exports,
        ...(syncFastPathBlocker !== undefined && { syncFastPathBlocker }),
        ...(jspiRequirement !== undefined && { jspiRequirement }),
    };
}
