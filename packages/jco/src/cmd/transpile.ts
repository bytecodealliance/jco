/* global Buffer */

import { transpile, transpileBytes } from "@bytecodealliance/jco-transpile";

import { typegenOptions, type TypegenOptions } from "../typegen-options.js";

import { writeFiles } from "../common.js";

declare const __vite_ssr_import_meta__: ImportMeta;
declare const globalCreateRequire: typeof import("node:module").createRequire;

const DNS_CAPABILITY = "jco:node/dns@0.1.0";
// Async selectors support exact function names, not interface-scoped wildcards.
const DNS_ASYNC_IMPORTS = [
    "lookup",
    "lookup-service",
    "resolve4",
    "resolve6",
    "resolve-any",
    "resolve-caa",
    "resolve-cname",
    "resolve-mx",
    "resolve-naptr",
    "resolve-ns",
    "resolve-ptr",
    "resolve-soa",
    "resolve-srv",
    "resolve-tlsa",
    "resolve-txt",
    "reverse",
].map((name) => `${DNS_CAPABILITY}#${name}`);
const HTTP_CAPABILITY = "jco:node/http@0.1.0";
const HTTP_ASYNC_IMPORTS = [
    `${HTTP_CAPABILITY}#request`,
    `${HTTP_CAPABILITY}#[method]client-request.socket`,
    `${HTTP_CAPABILITY}#[method]client-request.response`,
    `${HTTP_CAPABILITY}#[method]server.listen`,
    `${HTTP_CAPABILITY}#[method]server.close`,
    `${HTTP_CAPABILITY}#[method]server.get-connections`,
];
const HTTP2_CAPABILITY = "jco:node/http2@0.1.0";
const HTTP2_ASYNC_IMPORTS = [
    `${HTTP2_CAPABILITY}#[method]client-session.ready`,
    `${HTTP2_CAPABILITY}#[method]client-stream.finish`,
    `${HTTP2_CAPABILITY}#[method]client-session.close`,
    `${HTTP2_CAPABILITY}#[method]client-session.settings`,
    `${HTTP2_CAPABILITY}#[method]client-session.ping`,
    `${HTTP2_CAPABILITY}#[method]server.listen`,
    `${HTTP2_CAPABILITY}#[method]server.close`,
];
const DEFAULT_NODE_CAPABILITY_MAP = {
    "jco:node/crypto-kdf@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/crypto/kdf/host",
    "jco:node/timers@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/timers/host",
    "jco:node/v8@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/v8/host",
    "jco:node/tls@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tls/node-host",
    "jco:node/dgram@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/dgram/host",
    "wasi:tls/types@0.2.0-draft": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tls/host",
    "jco:node/child-process@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/child-process/host",
    "jco:node/worker-threads@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/worker-threads/host",
    "jco:node/cluster@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/cluster/host",
    "jco:node/trace-events@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/trace-events/host",
    "jco:node/console@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/console/host",
    "jco:node/sqlite@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/sqlite/host",
    "jco:node/dns@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/dns/host",
    "jco:node/fs@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/fs/host",
    "jco:node/process@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/process/host",
    "jco:node/os@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/os/host",
    "jco:node/zlib@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/zlib/host",
    "jco:node/tty@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tty/host",
    "jco:node/wasi@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/wasi/host",
    "jco:node/ffi@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/26.x.x/ffi/host",
    "jco:node/http@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/http/host",
    "jco:node/inspector@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/inspector/host",
    "jco:node/http2@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/http2/host",
};

/** Apply deny-by-default host mappings while preserving explicit application choices. */
export function withDefaultNodeCapabilityMap(map?: Record<string, string>): Record<string, string> {
    return Object.assign({}, DEFAULT_NODE_CAPABILITY_MAP, map);
}

function appendUnique(values: string[] | undefined, value: string): string[] {
    return values?.includes(value) ? values : [...(values ?? []), value];
}

/** Configure host-backed Node capabilities and their required binding mode. */
export function withDefaultNodeCapabilities(opts: TranspileOpts): TranspileOpts {
    if (
        opts.map?.["jco:node/tls@0.1.0"] !== undefined &&
        opts.map["jco:node/tls@0.1.0"] !== DEFAULT_NODE_CAPABILITY_MAP["jco:node/tls@0.1.0"]
    ) {
        opts.asyncMode = "jspi";
        opts.asyncExports = appendUnique(opts.asyncExports, "*");
    }
    const hasAsyncDnsProvider =
        opts.map?.[DNS_CAPABILITY] !== undefined &&
        opts.map[DNS_CAPABILITY] !== DEFAULT_NODE_CAPABILITY_MAP[DNS_CAPABILITY];
    if (hasAsyncDnsProvider) {
        // The Node DNS provider returns a promise. JSPI suspends its synchronous
        // Preview 2 WIT import, and every possibly-transitive export is promising.
        opts.asyncMode = "jspi";
        for (const asyncImport of DNS_ASYNC_IMPORTS) {
            opts.asyncImports = appendUnique(opts.asyncImports, asyncImport);
        }
        opts.asyncExports = appendUnique(opts.asyncExports, "*");
    }
    const hasAsyncHttpProvider =
        opts.map?.[HTTP_CAPABILITY] !== undefined &&
        opts.map[HTTP_CAPABILITY] !== DEFAULT_NODE_CAPABILITY_MAP[HTTP_CAPABILITY];
    if (hasAsyncHttpProvider) {
        // The opt-in Node HTTP provider buffers an asynchronous request. JSPI
        // suspends the synchronous Preview 2 WIT import while it is in flight.
        opts.asyncMode = "jspi";
        for (const asyncImport of HTTP_ASYNC_IMPORTS) {
            opts.asyncImports = appendUnique(opts.asyncImports, asyncImport);
        }
        opts.asyncExports = appendUnique(opts.asyncExports, "*");
    }
    const hasAsyncHttp2Provider =
        opts.map?.[HTTP2_CAPABILITY] !== undefined &&
        opts.map[HTTP2_CAPABILITY] !== DEFAULT_NODE_CAPABILITY_MAP[HTTP2_CAPABILITY];
    if (hasAsyncHttp2Provider) {
        // A direct Node HTTP/2 provider waits on real sessions, streams, and
        // server callbacks. JSPI suspends those typed resource methods.
        opts.asyncMode = "jspi";
        for (const asyncImport of HTTP2_ASYNC_IMPORTS) {
            opts.asyncImports = appendUnique(opts.asyncImports, asyncImport);
        }
        opts.asyncExports = appendUnique(opts.asyncExports, "*");
    }
    const sqlite = "jco:node/sqlite@0.1.0";
    if (opts.map?.[sqlite] !== undefined && opts.map[sqlite] !== DEFAULT_NODE_CAPABILITY_MAP[sqlite]) {
        opts.asyncMode = "jspi";
        opts.asyncImports = appendUnique(opts.asyncImports, `${sqlite}#backup`);
        opts.asyncExports = appendUnique(opts.asyncExports, "*");
    }
    // Instantiation output takes an import object keyed by WIT interface name; the
    // deny-by-default module map exists for ESM output, whose imports must resolve to
    // a module, and would only rename those keys here.
    if (!opts.instantiation) {
        opts.map = withDefaultNodeCapabilityMap(opts.map);
    }
    return opts;
}

export interface TranspileOpts extends TypegenOptions {
    name?: string;
    instantiation?: "async" | "sync";
    importBindings?: "js" | "optimized" | "hybrid" | "direct-optimized";
    map?: Record<string, string>;
    asyncMode?: "sync" | "jspi";
    asyncImports?: string[];
    asyncExports?: string[];
    validLiftingOptimization?: boolean;
    tracing?: boolean;
    callTracking?: boolean;
    noComponentErrorWrapping?: boolean;
    nodejsCompat?: boolean;
    tlaCompat?: boolean;
    base64Cutoff?: number;
    js?: boolean;
    minify?: boolean;
    eagerCompile?: boolean;
    optimize?: boolean;
    namespacedExports?: boolean;
    outDir?: string;
    multiMemory?: boolean;
    perfStringsSkipCopyUtf8Validation?: boolean;
    perfStringsSkipCopyUtf16Validation?: boolean;
    /** Defaults to on; `false` (`--no-perf-sync-fast-path`) creates a task for every call. */
    perfSyncFastPath?: boolean;
    bindgenEnableWasmExnref?: boolean;
    experimentalIdlImports?: boolean;
    optArgs?: string[];
    wasmOptBin?: string[];
    quiet?: boolean;
    noTypescript?: boolean;
    wasiShim?: boolean;
    /** Optional module specifier imported by generated bindings, never loaded during transpilation. */
    cmRuntimeEsModule?: string;
    cmRuntimeSyncImports?: boolean;
    cmRuntimeTarget?: "current" | "compatible";
    /** Whether the bundled Component Model runtime keeps its diagnostics. */
    runtimeProfile?: "checked" | "debug";
    flagsAsBigInt?: boolean;
    variantsInlineCases?: boolean;
    useNamespaceObjects?: boolean;
    enumValuesScreamingSnakeCase?: boolean;
}

// These re-exports exist to avoid breaking backwards compatibility
export { types, guestTypes, typesComponent } from "./types.js";

/**
 * Transpile a component, given a path.
 *
 * @param {string} componentPath
 * @param {TranspileOpts} opts
 * @param {object} comander `Program` object
 */
export async function transpileCmd(componentPath: string, opts: TranspileOpts, program?: any): Promise<string[]> {
    const result = await transpile(componentPath, prepOpts(opts, program));
    const { files, imports } = result;
    await writeFiles(files, opts.quiet ? false : "Transpiled JS Component Files");
    warnJspiRequirement(result, opts);
    return imports;
}

/**
 * Warn when the bindings need JavaScript Promise Integration although JSPI was
 * not requested, since they then fail to load on engines without it.
 *
 * @param {object} result - the transpilation result, which names the boundary
 *   that needs JSPI when the transpiler reports one
 * @param {TranspileOpts} opts - the transpilation options
 */
function warnJspiRequirement(result: object, opts: TranspileOpts) {
    const requirement =
        "jspiRequirement" in result && typeof result.jspiRequirement === "string" ? result.jspiRequirement : undefined;
    if (opts.quiet || opts.asyncMode === "jspi" || requirement === undefined) {
        return;
    }
    console.warn(
        `warning: these bindings need JavaScript Promise Integration (WebAssembly.Suspending and WebAssembly.promising) for ${requirement}`,
    );
}

/**
 * Transpile a component, given WebAssembly bytes.
 *
 * @param {Uint8Array} component
 * @param {TranspileOpts} [opts]
 * @returns {Promise<{ files: { [filename: string]: Uint8Array }, imports: string[], exports: [string, 'function' | 'instance'][], syncFastPathBlocker?: string, jspiRequirement?: string }>}
 */
export async function transpileComponent(component: Uint8Array, opts: TranspileOpts = {}) {
    return transpileBytes(component, prepOpts(opts)) as Promise<{
        files: Record<string, Uint8Array>;
        imports: string[];
        exports: [string, "function" | "instance"][];
        syncFastPathBlocker?: string;
        jspiRequirement?: string;
    }>;
}

function prepOpts(opts: any, program?: any) {
    Object.assign(opts, typegenOptions(opts));

    // Commander derives `flagsAsBigint` from `--flags-as-bigint`, while the
    // public API uses the conventional TypeScript spelling `flagsAsBigInt`.
    opts.flagsAsBigInt ??= opts.flagsAsBigint;

    // Preserve jco's existing ComponentError behavior even though the lower-level
    // jco-transpile API defaults to throwing raw top-level result error payloads.
    opts.noComponentErrorWrapping ??= opts.componentErrorWrapping === false;

    // On unless `--no-perf-sync-fast-path` is given, whatever the default of the
    // jco-transpile release in use.
    opts.perfSyncFastPath ??= true;

    const varIdx = program?.parent.rawArgs.indexOf("--");
    if (varIdx !== undefined && varIdx !== -1) {
        opts.optArgs = program.parent.rawArgs.slice(varIdx + 1);
    }

    if (opts.map) {
        if (typeof opts.map === "string") {
            opts.map = opts.map.split(",");
        }
        if (Array.isArray(opts.map)) {
            opts.map = Object.fromEntries(opts.map.map((s: string) => s.split("=")));
        }
    }
    // Host-backed Node capabilities are never granted implicitly. Components use
    // deny-by-default shims unless the application explicitly replaces their maps.
    withDefaultNodeCapabilities(opts);

    return opts;
}

// see: https://github.com/vitest-dev/vitest/issues/6953#issuecomment-2505310022
if (typeof __vite_ssr_import_meta__ !== "undefined") {
    __vite_ssr_import_meta__.resolve = (path) => "file://" + globalCreateRequire(import.meta.url).resolve(path);
}
