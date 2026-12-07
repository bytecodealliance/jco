/**
 * Public entry point for `@bytecodealliance/jco/bundle`.
 *
 * Bundles component source the way `jco componentize --bundle` does, for tools that need to
 * drive that step themselves.
 *
 * @experimental These exports may change incompatibly without a semver-major release.
 *
 * @module
 */
export {
    bundleComponentChunk,
    bundleComponentSource,
    classifyComponentSource,
    loadBundleConfig,
    type BundleComponentSourceOptions,
    type BundledComponentChunk,
} from "../bundle.js";

export { engineCompatPlugin } from "../engine-compat.js";
