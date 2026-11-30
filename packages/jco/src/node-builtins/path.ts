import { PATH_WIT_REQUIREMENT, PATH_P3_WIT_REQUIREMENT } from "../node-wit.js";
import { environmentProvider, providerVersions } from "./wasi-version.js";
import { VIRTUAL_PREFIX, type BuiltinContext, type BuiltinAdapter } from "./shared.js";

const PATH_SPECIFIERS = new Map([
    ["node:path", "default"],
    ["node:path/posix", "posix"],
    ["node:path/win32", "win32"],
]);

/** Source of the shared `node:path` core, which owns the single WASI-backed path instance */
function pathCore(version: string, factoryPath: string) {
    const provider = environmentProvider(version);
    return `
${provider.imports}
import { createPath } from ${JSON.stringify(factoryPath)};
export const portablePath = createPath({ ${provider.members} });
`;
}

/** Source of a `node:path`, `node:path/posix`, or `node:path/win32` adapter */
function pathAdapter(specifier: string, version: string) {
    const namespace = PATH_SPECIFIERS.get(specifier);
    return `
import { portablePath } from ${JSON.stringify(`${VIRTUAL_PREFIX}path-core@${version}`)};
const path = ${namespace === "default" ? "portablePath" : `portablePath.${namespace}`};
export default path;
export const _makeLong = path._makeLong;
export const basename = path.basename;
export const delimiter = path.delimiter;
export const dirname = path.dirname;
export const extname = path.extname;
export const format = path.format;
export const matchesGlob = path.matchesGlob;
export const isAbsolute = path.isAbsolute;
export const join = path.join;
export const normalize = path.normalize;
export const parse = path.parse;
export const posix = path.posix;
export const relative = path.relative;
export const resolve = path.resolve;
export const sep = path.sep;
export const toNamespacedPath = path.toNamespacedPath;
export const win32 = path.win32;
`;
}

export function createPathBuiltin({ options, worldMetadata, stdModule }: BuiltinContext): BuiltinAdapter {
    return {
        resolveId(id) {
            if (!PATH_SPECIFIERS.has(id)) {
                return null;
            }
            const versions = providerVersions(worldMetadata, "cli", "environment");
            if (versions.length > 1) {
                throw new Error("node:path cannot select among multiple wasi:cli/environment versions");
            }
            let version = versions[0];
            if (!version) {
                const requirement = options.wasiVersion === "0.3.x" ? PATH_P3_WIT_REQUIREMENT : PATH_WIT_REQUIREMENT;
                options.withRequiredWitImports?.(requirement);
                version = requirement.witImport.split("@")[1];
            }
            return `${VIRTUAL_PREFIX}${id}@${version}`;
        },
        load(id) {
            if (!id.startsWith(VIRTUAL_PREFIX)) {
                return null;
            }
            const value = id.slice(VIRTUAL_PREFIX.length);
            const separator = value.lastIndexOf("@");
            const specifier = value.slice(0, separator);
            const version = value.slice(separator + 1);
            if (specifier === "path-core") {
                const wasiVersion = version.startsWith("0.3.") ? "0.3.x" : "0.2.x";
                return pathCore(version, stdModule(options.pathFactory, "path", "24.x.x", wasiVersion));
            }
            return PATH_SPECIFIERS.has(specifier) ? pathAdapter(specifier, version) : null;
        },
    };
}
