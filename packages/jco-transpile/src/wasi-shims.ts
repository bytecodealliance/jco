// Stable WASI 0.3 patch releases share the current shim. Include every patch
// through the supported one, but only explicitly supported release candidates.
const LAST_SUPPORTED_P3_PATCH = 3;
const SUPPORTED_P3_VERSIONS = [
    '0.3.0-rc-2026-03-15',
    ...Array.from({ length: LAST_SUPPORTED_P3_PATCH + 1 }, (_, patch) => `0.3.${patch}`),
];

/** Build a fresh import map so callers can override individual mappings. */
export function defaultWasiShims(): Record<string, string> {
    const shims: Record<string, string> = {};
    const modules = ['cli', 'clocks', 'filesystem', 'http', 'io', 'random', 'sockets'];
    for (const name of modules) {
        shims[`wasi:${name}/*`] = `@bytecodealliance/preview2-shim/${name}#*`;
    }
    for (const version of SUPPORTED_P3_VERSIONS) {
        for (const name of modules) {
            if (name !== 'io') {
                shims[`wasi:${name}/*@${version}`] = `@bytecodealliance/preview3-shim/${name}#*`;
            }
        }
    }
    return shims;
}
