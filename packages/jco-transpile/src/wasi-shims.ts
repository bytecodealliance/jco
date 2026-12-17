// Bindgen matches semver-compatible versions, so `0.3.0` covers every stable
// 0.3 release, including future ones. Release candidates only match exactly.
const SUPPORTED_P3_VERSIONS = ['0.3.0-rc-2026-03-15', '0.3.0'];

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
