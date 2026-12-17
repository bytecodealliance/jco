/**
 * Public entry point for `@bytecodealliance/jco/node-builtins`.
 *
 * Exposes the Rolldown plugin that adapts Node builtins for components, together with what a
 * caller needs to add the WIT imports those adapters require to a world.
 *
 * @experimental Node builtin compatibility is experimental. These exports, including the
 * individual `NodeBuiltinOptions` fields, may change incompatibly without a semver-major release.
 *
 * @module
 */
export {
    nodeBuiltinPlugin,
    nodeErrorGlobals,
    nodeGlobals,
    type NodeBuiltinOptions,
    type NodeErrorGlobalsOptions,
    type NodeGlobalsOptions,
    type NodeWasiVersion,
    type NodejsHttp2Via,
    type NodejsHttpVia,
    type NodejsTlsVia,
    type NodejsVfsVia,
    type WorldMetadata,
} from "../node-builtins/index.js";

export {
    injectNodeWitImports,
    witInjectionWarnings,
    type NodeGuestExport,
    type NodeWitRequirement,
    type WitInjectionResult,
} from "../node-wit.js";
