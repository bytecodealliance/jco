import { createCryptoBuiltin } from "./crypto.js";
import { createPortableUnenvBuiltin } from "./unenv.js";
import { type WorldMetadata, type NodeBuiltinOptions } from "./types.js";
import { type Plugin } from "rolldown";
import { createGlobalsBuiltin } from "./globals.js";
import { createAssertBuiltin } from "./assert.js";
import { createModuleBuiltin } from "./module.js";
import { createFfiBuiltin } from "./ffi.js";
import { createInspectorBuiltin } from "./inspector.js";
import { createDomainBuiltin } from "./domain.js";
import { createTimersBuiltin } from "./timers.js";
import { createTraceEventsBuiltin } from "./trace-events.js";
import { createPerfHooksBuiltin } from "./perf-hooks.js";
import { createDiagnosticsChannelBuiltin } from "./diagnostics-channel.js";
import { createAsyncHooksBuiltin } from "./async-hooks.js";
import { createEventsBuiltin } from "./events.js";
import { createProcessBuiltin } from "./process.js";
import { createOsBuiltin } from "./os.js";
import { createTestBuiltin } from "./test.js";
import { createUtilBuiltin } from "./util.js";
import { createSqliteBuiltin } from "./sqlite.js";
import { createReadlineBuiltin } from "./readline.js";
import { createReplBuiltin } from "./repl.js";
import { createStringDecoderBuiltin } from "./string-decoder.js";
import { createZlibBuiltin } from "./zlib.js";
import { createTtyBuiltin } from "./tty.js";
import { createWasiBuiltin } from "./wasi.js";
import { createV8Builtin } from "./v8.js";
import { createStreamBuiltin } from "./stream.js";
import { createClusterBuiltin } from "./cluster.js";
import { createWorkerThreadsBuiltin } from "./worker-threads.js";
import { createVmBuiltin } from "./vm.js";
import { createChildProcessBuiltin } from "./child-process.js";
import { createConsoleBuiltin } from "./console.js";
import { createDgramBuiltin } from "./dgram.js";
import { createDnsBuiltin } from "./dns.js";
import { createVfsBuiltin } from "./vfs.js";
import { createFsBuiltin } from "./fs.js";
import { createNetBuiltin } from "./net.js";
import { createHttpBuiltin } from "./http.js";
import { createHttpsBuiltin } from "./https.js";
import { createTlsBuiltin } from "./tls.js";
import { createHttp2Builtin } from "./http2.js";
import { createBufferBuiltin } from "./buffer.js";
import { createQuerystringBuiltin } from "./querystring.js";
import { createUrlBuiltin } from "./url.js";
import { createPathBuiltin } from "./path.js";
import { usesPreview3 } from "./wasi-version.js";
import { composeBuiltins, stdModuleResolver, VIRTUAL_PREFIX } from "./shared.js";
import { preserveAsyncIteratorProbes } from "../engine-compat.js";
import { type NodeWitRequirement } from "../node-wit.js";

export type {
    NodeBuiltinOptions,
    NodeWasiVersion,
    NodejsHttpVia,
    NodejsVfsVia,
    NodejsHttp2Via,
    NodejsTlsVia,
    WorldMetadata,
    NodeErrorGlobalsOptions,
    NodeGlobalsOptions,
} from "./types.js";

export { nodeErrorGlobals, nodeGlobals } from "./globals.js";

export { INSPECTOR_CALLBACKS_SPECIFIER } from "./inspector.js";

export { HTTP_CALLBACKS_SPECIFIER } from "./http.js";

export { HTTP2_CALLBACKS_SPECIFIER } from "./http2.js";

/** Create Jco's virtual adapters for supported Node builtins. */
export function nodeBuiltinPlugin(worldMetadata: WorldMetadata, options: NodeBuiltinOptions = {}): Plugin {
    const withRequiredWitImports = options.withRequiredWitImports ?? options.onWitRequirement;
    // A builtin names its WIT requirements when its specifier resolves, before the module backing
    // it is known. Hold them per resolved module until the bundle shows which host interfaces it
    // really imports.
    const requested = new Map<string, NodeWitRequirement[]>();
    let resolving: NodeWitRequirement[] | undefined;
    const wasiVersion = options.wasiVersion ?? (usesPreview3(worldMetadata) ? "0.3.x" : "0.2.x");
    const context = {
        stdModule: stdModuleResolver(wasiVersion),
        worldMetadata,
        options: {
            ...options,
            wasiVersion,
            withRequiredWitImports: (requirement: NodeWitRequirement) => void resolving?.push(requirement),
        },
    };
    const adapters = [
        createGlobalsBuiltin,
        createAssertBuiltin,
        createModuleBuiltin,
        createFfiBuiltin,
        createInspectorBuiltin,
        createDomainBuiltin,
        createPerfHooksBuiltin,
        createTraceEventsBuiltin,
        createTimersBuiltin,
        createDiagnosticsChannelBuiltin,
        createAsyncHooksBuiltin,
        createEventsBuiltin,
        createProcessBuiltin,
        createOsBuiltin,
        createSqliteBuiltin,
        createReadlineBuiltin,
        createReplBuiltin,
        createTestBuiltin,
        createUtilBuiltin,
        createStringDecoderBuiltin,
        createTtyBuiltin,
        createZlibBuiltin,
        createWasiBuiltin,
        createV8Builtin,
        createStreamBuiltin,
        createClusterBuiltin,
        createWorkerThreadsBuiltin,
        createVmBuiltin,
        createChildProcessBuiltin,
        createConsoleBuiltin,
        createDgramBuiltin,
        createDnsBuiltin,
        createFsBuiltin,
        createVfsBuiltin,
        createNetBuiltin,
        createHttpBuiltin,
        createHttpsBuiltin,
        createTlsBuiltin,
        createHttp2Builtin,
        createBufferBuiltin,
        createQuerystringBuiltin,
        createPathBuiltin,
        createUrlBuiltin,
        createCryptoBuiltin,
        createPortableUnenvBuiltin,
    ];
    const composed = composeBuiltins(adapters.map((create) => create(context)));
    const resolveBuiltin = (id: string, importer?: string): string | null => {
        resolving = [];
        try {
            const resolved = composed.resolveId(id, importer);
            if (resolved !== null && resolving.length > 0) {
                requested.set(resolved, resolving);
            }
            return resolved;
        } finally {
            resolving = undefined;
        }
    };
    return {
        name: "jco-node-builtins",
        options(config) {
            return { ...config, transform: { ...config.transform, target: config.transform?.target ?? "es2016" } };
        },
        transform(code, id) {
            return preserveAsyncIteratorProbes(code, id) ?? null;
        },
        resolveId(id, importer, extraOptions) {
            if (id === "node:events" && extraOptions?.kind === "require-call") {
                return `${VIRTUAL_PREFIX}commonjs-events.cjs`;
            }
            if (id === "node:assert" && extraOptions?.kind === "require-call") {
                return `${VIRTUAL_PREFIX}commonjs-assert.cjs`;
            }
            if (id === "node:stream" && extraOptions?.kind === "require-call") {
                return `${VIRTUAL_PREFIX}commonjs-stream`;
            }
            if (id.startsWith(VIRTUAL_PREFIX)) {
                return id;
            }
            const resolved = resolveBuiltin(id, importer);
            if (resolved !== null) {
                return resolved;
            }
            if (BARE_SPECIFIER_BUILTINS.has(id)) {
                return Promise.resolve(this.resolve(id, importer, { skipSelf: true })).then((installed) =>
                    installed
                        ? null
                        : id === "stream"
                          ? `${VIRTUAL_PREFIX}commonjs-stream`
                          : (id === "events" || id === "assert") && extraOptions?.kind === "require-call"
                            ? `${VIRTUAL_PREFIX}commonjs-${id}.cjs`
                            : resolveBuiltin(`node:${id}`, importer),
                );
            }
            return null;
        },

        load(id) {
            if (id === `${VIRTUAL_PREFIX}commonjs-events.cjs`) {
                return `module.exports = require(${JSON.stringify(`${VIRTUAL_PREFIX}node:events`)}).default;`;
            }
            if (id === `${VIRTUAL_PREFIX}commonjs-assert.cjs`) {
                return `module.exports = require(${JSON.stringify(`${VIRTUAL_PREFIX}node:assert`)}).default;`;
            }
            return id.startsWith(VIRTUAL_PREFIX) ? composed.load(id) : null;
        },

        generateBundle(_outputOptions, bundle) {
            if (!withRequiredWitImports) {
                return;
            }
            const imported = new Set(
                Object.values(bundle).flatMap((output) => (output.type === "chunk" ? output.imports : [])),
            );
            // The requirements of one builtin stand or fall together: a world must also declare
            // interfaces the bundle only reaches through another interface's types. A builtin
            // that imports none of them was replaced by a module needing no host capability.
            const reported = new Set<NodeWitRequirement>();
            for (const requirements of requested.values()) {
                if (!requirements.some(({ witImport }) => imported.has(witImport))) {
                    continue;
                }
                for (const requirement of requirements) {
                    if (!reported.has(requirement)) {
                        reported.add(requirement);
                        withRequiredWitImports(requirement);
                    }
                }
            }
        },
    };
}

// Preserve normal package resolution before falling back to an audited bare builtin.
const BARE_SPECIFIER_BUILTINS = new Set([
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "assert",
    "assert/strict",
    "fs",
    "fs/promises",
    "dns",
    "dns/promises",
    "buffer",
    "querystring",
    "process",
    "tty",
    "url",
    "util",
    "util/types",
    "zlib",
    "async_hooks",
    "child_process",
    "cluster",
    "console",
    "crypto",
    "diagnostics_channel",
    "domain",
    "events",
    "http",
    "https",
    "net",
    "os",
    "tls",
    "worker_threads",
    "module",
    "stream",
    "stream/promises",
    "string_decoder",
    "timers",
]);
