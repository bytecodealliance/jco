/**
 * Public entry point for `@bytecodealliance/jco/componentize`.
 *
 * Kept apart from the package's main entry point so that importing the transpile API does not
 * load the componentization backends.
 *
 * @experimental These exports may change incompatibly without a semver-major release.
 *
 * @module
 */
export { componentize, worldMetadataFor, type ComponentizeOptions } from "../cmd/componentize.js";
