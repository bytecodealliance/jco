import { isAbsolute, resolve } from "node:path";
import type { Plugin } from "rolldown";

/** Mappings as accepted by `--map`: `specifier=target` entries, or an object of the same. */
export type ImportMappings = Record<string, string> | string[];

/** Guest module that supplies a mapped import. */
export interface ImportTarget {
    module: string;
    /** Export of `module` that holds the interface, given as `module#member`. */
    member?: string;
}

/** Look up the guest module mapped to an import, if there is one. */
export type ImportMap = (specifier: string) => ImportTarget | undefined;

const VIRTUAL_PREFIX = "\0jco-import-map:";
const WIT_INTERFACE = /^[a-z][\w-]*:[a-z][\w-]*\//i;
const RELATIVE_PATH = /^\.{1,2}[\\/]/;

/**
 * Create the lookup for a set of import mappings.
 *
 * Keys match in the order `jco transpile --map` uses: exact, exact without the version, versioned
 * wildcard, highest semver-compatible version, then unversioned wildcard. Relative targets are
 * resolved against the working directory.
 *
 * @param {ImportMappings} mappings
 * @returns {ImportMap}
 */
export function createImportMap(mappings: ImportMappings): ImportMap {
    const entries = Array.isArray(mappings) ? mappings.map(parseMapping) : Object.entries(mappings);
    const map = new Map(entries);

    return (specifier) => {
        const target = lookup(map, specifier);
        return target === undefined ? undefined : parseTarget(target);
    };
}

/** Split one `specifier=target` argument. */
function parseMapping(mapping: string): [string, string] {
    const separator = mapping.indexOf("=");
    if (separator <= 0 || separator === mapping.length - 1) {
        throw new Error(`invalid --map value "${mapping}", expected <specifier>=<module>`);
    }
    return [mapping.slice(0, separator), mapping.slice(separator + 1)];
}

/** Split a target into its module and optional `#member`; a leading `#` belongs to the module. */
function parseTarget(target: string): ImportTarget {
    const hash = target.indexOf("#", 1);
    const module = hash === -1 ? target : target.slice(0, hash);
    return {
        module: RELATIVE_PATH.test(module) || isAbsolute(module) ? resolve(module) : module,
        ...(hash === -1 ? {} : { member: target.slice(hash + 1) }),
    };
}

/** Find the raw target for a specifier. Only WIT interface names match anything but an exact key. */
function lookup(map: Map<string, string>, specifier: string): string | undefined {
    const exact = map.get(specifier);
    if (exact !== undefined || !WIT_INTERFACE.test(specifier)) {
        return exact;
    }
    const [base, version] = splitVersion(specifier);
    const unversioned = map.get(base);
    if (unversioned !== undefined) {
        return unversioned;
    }

    const entries = [...map].map(([key, target]) => ({ key, target }));
    const versionedKeys = entries.filter(({ key }) => key.includes("@"));
    for (const { key, target } of versionedKeys) {
        const matched = matchWildcard(key, target, specifier);
        if (matched !== undefined) {
            return matched;
        }
    }

    // Precedes unversioned wildcards, so that a patch release finds the entry for its own version.
    const wanted = parseVersion(version);
    let best: { target: string; patch: number[] } | undefined;
    for (const { key, target } of wanted ? versionedKeys : []) {
        const [keyBase, keyVersion] = splitVersion(key);
        const candidate = parseVersion(keyVersion);
        if (candidate?.compatible !== wanted?.compatible || !candidate) {
            continue;
        }
        const matched = keyBase === base ? target : matchWildcard(keyBase, target, base);
        if (matched !== undefined && (!best || isNewer(candidate.patch, best.patch))) {
            best = { target: matched, patch: candidate.patch };
        }
    }
    if (best) {
        return best.target;
    }

    for (const { key, target } of entries) {
        const matched = key.includes("@") ? undefined : matchWildcard(key, target, base);
        if (matched !== undefined) {
            return matched;
        }
    }
    return undefined;
}

/** Split `namespace:package/interface@version` at the version. */
function splitVersion(name: string): [base: string, version: string | undefined] {
    const at = name.indexOf("@");
    return at === -1 ? [name, undefined] : [name.slice(0, at), name.slice(at + 1)];
}

/** Parse a release version into its compatibility range; prereleases and 0.0.x match exactly only. */
function parseVersion(version: string | undefined): { compatible: string; patch: number[] } | undefined {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\+.*)?$/.exec(version ?? "");
    if (!match) {
        return undefined;
    }
    const [major, minor, patch] = match.slice(1).map(Number);
    if (major === 0 && minor === 0) {
        return undefined;
    }
    return { compatible: major === 0 ? `0.${minor}` : `${major}`, patch: [minor, patch] };
}

function isNewer([minor, patch]: number[], [otherMinor, otherPatch]: number[]): boolean {
    return minor === otherMinor ? patch > otherPatch : minor > otherMinor;
}

/** Match a key holding one `*`, substituting what it matched into the target. */
function matchWildcard(key: string, target: string, name: string): string | undefined {
    const star = key.indexOf("*");
    if (star === -1) {
        return undefined;
    }
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (name.length < prefix.length + suffix.length || !name.startsWith(prefix) || !name.endsWith(suffix)) {
        return undefined;
    }
    return target.replaceAll("*", () => name.slice(prefix.length, name.length - suffix.length));
}

/**
 * Rolldown plugin that bundles the modules mapped imports name.
 *
 * A module may import the interface it is mapped to, which reaches the host's implementation. That
 * lets it wrap an import rather than replace it.
 *
 * @param {ImportMap} importMap
 * @param {string} entry - module that package targets are resolved from
 * @returns {Plugin}
 */
export function importMapPlugin(importMap: ImportMap, entry: string): Plugin {
    const members = new Map<string, { module: string; member: string }>();
    const unresolved = new Map<string, string>();
    return {
        name: "jco-import-map",

        async resolveId(id, importer) {
            const target = importMap(id);
            if (!target) {
                return null;
            }
            const resolved = await this.resolve(target.module, entry, { skipSelf: true });
            if (!resolved) {
                // A wildcard also covers interfaces that only unused code reaches, so wait to see
                // whether the import outlives tree shaking.
                const missingId = `${VIRTUAL_PREFIX}missing:${id}.cjs`;
                unresolved.set(missingId, `unable to resolve "${target.module}", which --map supplies for "${id}"`);
                return { id: missingId, moduleSideEffects: false };
            }
            if (resolved.id === importer) {
                return { id, external: true };
            }
            if (target.member === undefined) {
                return resolved;
            }

            // Interface members are camel-cased, as they are by `jco transpile --map`.
            const member = target.member.replace(/-+(.)/g, (_, letter: string) => letter.toUpperCase());
            const virtualId = `${VIRTUAL_PREFIX}${resolved.id}#${member}.cjs`;
            members.set(virtualId, { module: resolved.id, member });
            return virtualId;
        },

        load(id) {
            if (unresolved.has(id)) {
                return "module.exports = {};";
            }
            const target = members.get(id);
            // An interface object's members are only known at runtime. CommonJS exports are the form
            // of module whose named imports are looked up then.
            return target
                ? `module.exports = require(${JSON.stringify(target.module)})[${JSON.stringify(target.member)}];`
                : null;
        },

        generateBundle(_outputOptions, bundle) {
            for (const item of Object.values(bundle)) {
                const missing = item.type === "chunk" ? item.moduleIds.find((id) => unresolved.has(id)) : undefined;
                if (missing !== undefined) {
                    throw new Error(unresolved.get(missing));
                }
            }
        },
    };
}
