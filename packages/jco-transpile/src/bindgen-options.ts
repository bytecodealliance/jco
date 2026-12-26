import type {
    AsyncMode as WITAsyncMode,
    InstantiationMode as WITInstantiationMode,
} from '../vendor/js-component-bindgen-component.js';
import type { TranspilationOptions } from './transpile.js';

/**
 * Translate transpilation options into options of the bindgen's `generate()`.
 *
 * This only maps and defaults options; it has no dependencies of its own, so
 * that bindings can be generated where Node.js built-ins are not available.
 *
 * @param opts - transpilation options, with any WASI shim map already applied
 * @returns the options to generate bindings with
 */
export function bindgenOptions(opts: TranspilationOptions) {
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

    return {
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
        coreCompressionCutoff: opts.coreCompressionCutoff ?? 0,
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
}
