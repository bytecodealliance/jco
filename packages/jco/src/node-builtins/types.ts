import { type NodeWitRequirement } from "../node-wit.js";

/** Interface of a WIT world, as reported by `componentWitMetadataForWorld` */
interface WorldInterface {
    namespace?: string;
    package?: string;
    interface?: string;
    version?: { major: bigint; minor: bigint; patch: bigint; pre?: string } | null;
}

/** Metadata of the WIT world a component is being built against */
export interface WorldMetadata {
    imports: WorldInterface[];
    exports: WorldInterface[];
}

export type NodeWasiVersion = "0.2.x" | "0.3.x";

export interface NodeBuiltinOptions {
    /** Default for adapters whose WASI interface is absent from the world. */
    wasiVersion?: NodeWasiVersion;
    nodejsCryptoVia?: "portable" | "direct";
    /** Supply typed task timers when the selected engine does not provide them. */
    hostTaskTimers?: boolean;
    /** Override the portable vm module when bundling or testing. */
    vmModule?: string;

    /** Select the filesystem host boundary for node:fs and node:vfs. Direct retains the default-deny filesystem mapping. */
    nodejsVfsVia?: NodejsVfsVia;
    /** Guest module exporting a WASI VFS resolveRoot callback. */
    vfsWasiConfigModule?: string;
    vfsModule?: string;
    /** Override the WASI factory, e.g. to configure its storage-root resolver. */
    vfsWasiFilesystemImplementationModule?: string;

    /** Override the worker_threads guest module for bundling/tests. */
    workerThreadsModule?: string;

    cryptoModule?: string;
    /** Path to jco-std's Node 24 path factory for the world's WASI version (overridable for tests). */
    pathFactory?: string;
    /** Path to jco-std's `wasi/0.2.x/node/24.x.x/assert` module (overridable for tests) */
    assertModule?: string;
    /** Path to jco-std's versioned `node:child_process` module (overridable for tests) */
    childProcessModule?: string;
    /** Path to jco-std's versioned `node:cluster` module (overridable for tests) */
    clusterModule?: string;
    /** Path to jco-std's versioned `node:console` module (overridable for tests) */
    consoleModule?: string;
    /** Path to jco-std's versioned `node:fs` module (overridable for tests) */
    fsModule?: string;
    /** Path to jco-std's versioned `node:fs/promises` module (overridable for tests) */
    fsPromisesModule?: string;
    /** Path to jco-std's versioned `node:async_hooks` module (overridable for tests) */
    asyncHooksModule?: string;
    /** Path to jco-std's versioned `node:domain` module (overridable for tests) */
    domainModule?: string;
    /** Path to jco-std's versioned `node:ffi` module (overridable for tests) */
    ffiModule?: string;
    /** Path to jco-std's versioned `node:inspector` module (overridable for tests) */
    inspectorModule?: string;
    /** Path to the versioned perf_hooks implementation (overridable for tests). */
    perfHooksModule?: string;
    /** Path to the versioned node:trace_events module (overridable for tests). */
    traceEventsModule?: string;
    /** Paths to the versioned timer modules (overridable for tests). */
    timersModule?: string;
    timersPromisesModule?: string;
    /** Path to jco-std's versioned `node:inspector/promises` module (overridable for tests) */
    inspectorPromisesModule?: string;
    /** Path to jco-std's versioned `node:module` module (overridable for tests) */
    moduleModule?: string;
    /** Path to jco-std's versioned `node:diagnostics_channel` module (overridable for tests) */
    diagnosticsChannelModule?: string;
    /** Path to the native Abort globals compatibility adapter (overridable for tests). */
    abortGlobalsModule?: string;
    /** Path to jco-std's versioned Errors globals module (overridable for tests) */
    errorsModule?: string;
    /** Path to jco-std's versioned `node:events` module (overridable for tests) */
    eventsModule?: string;
    /** Path to jco-std's versioned `node:os` module (overridable for tests) */
    osModule?: string;
    /** Path to the versioned node:sqlite guest module. */
    sqliteModule?: string;
    /** Paths to the versioned test runner and reporters (overridable for tests). */
    testModule?: string;
    testReportersModule?: string;
    /** Paths to the versioned portable util and util/types modules. */
    utilModule?: string;
    utilTypesModule?: string;
    /** Override the lazy node:process facade for integration tests. */
    processModule?: string;
    /** Path to jco-std's versioned `node:string_decoder` module (overridable for tests) */
    stringDecoderModule?: string;
    /** Path to jco-std's versioned `node:tty` module (overridable for tests) */
    ttyModule?: string;
    /** Path to jco-std's versioned `node:zlib` module (overridable for tests) */
    zlibModule?: string;
    /** Path to jco-std's versioned `node:wasi` module (overridable for tests) */
    wasiModule?: string;
    /** Path to the versioned node:v8 module (overridable for tests). */
    v8Module?: string;
    /** Paths to jco-std's capability-free readline modules (overridable for tests). */
    readlineModule?: string;
    readlinePromisesModule?: string;
    /** Path to jco-std's capability-free `node:repl` module (overridable for tests). */
    replModule?: string;
    /** Paths to jco-std's versioned stream modules (overridable for tests) */
    streamModule?: string;
    streamPromisesModule?: string;
    streamSchedulerModule?: string;
    streamEmitterModule?: string;
    streamConsumersModule?: string;
    streamIterModule?: string;
    /** Paths to jco-std's versioned DNS modules (overridable for tests) */
    dnsModule?: string;
    dnsPromisesModule?: string;
    /** Path to the versioned node:dgram guest module. */
    dgramModule?: string;
    /** Implementation used for `node:http` host operations. */
    nodejsHttpVia?: NodejsHttpVia;
    /** Paths to jco-std's HTTP modules (overridable for tests). */
    httpModule?: string;
    httpCoreModule?: string;
    httpWasiSocketsImplementationModule?: string;
    httpWasiHttpImplementationModule?: string;
    /** Paths to jco-std's HTTPS modules (overridable for tests). */
    httpsModule?: string;
    httpsCoreModule?: string;
    /** Path to jco-std's portable `node:net` core module (overridable for tests). */
    netCoreModule?: string;
    /** Implementation used for `node:http2` host operations. */
    nodejsHttp2Via?: NodejsHttp2Via;
    /** WASI socket module version supplied by the selected component engine. */
    wasiSocketsVersion?: "0.2.10" | "0.2.12";
    /** Paths to jco-std's HTTP/2 modules (overridable for tests). */
    http2Module?: string;
    http2CoreModule?: string;
    http2WasiSocketsImplementationModule?: string;
    http2WasiHttpImplementationModule?: string;
    /** Implementation used for `node:tls` host operations. */
    nodejsTlsVia?: NodejsTlsVia;
    /** Path to the versioned node:tls facade (overridable for tests). */
    tlsModule?: string;
    /** Paths to jco-std's portable TLS modules (overridable for tests). */
    tlsCoreModule?: string;
    tlsWasiTlsImplementationModule?: string;

    /**
     * Receives each WIT import the finished bundle requires for the Node builtins it uses.
     *
     * Called while the bundle is generated, once per requirement. A builtin whose bundled
     * implementation imports none of its host interfaces is not reported, so an override module
     * that fully replaces a builtin adds no WIT import.
     */
    withRequiredWitImports?: (requirement: NodeWitRequirement) => void;
    /** @deprecated Use `withRequiredWitImports`; remove in the next breaking release. */
    onWitRequirement?: (requirement: NodeWitRequirement) => void;

    /** Paths to the portable URL factory and UTF-8 adapter (overridable for tests). */
    urlFactory?: string;
    urlEncodingModule?: string;

    /** unenv aliases to resolve audited builtins against (overridable for tests) */
    unenvAliases?: Readonly<Record<string, string>>;
}

export type NodejsHttpVia = "direct" | "wasi-sockets" | "wasi-http";

export type NodejsHttp2Via = NodejsHttpVia;

export type NodejsTlsVia = "direct" | "wasi-tls";

export interface NodeErrorGlobalsOptions {
    /** Path to jco-std's versioned Errors globals module (overridable for tests). */
    errorsModule?: string;
}

export interface NodeGlobalsOptions extends NodeErrorGlobalsOptions {
    webGlobals?: boolean;
    timersModule?: string;
    processModule?: string;
    /** Path to the native Abort globals compatibility adapter (overridable for tests). */
    abortGlobalsModule?: string;
    /** Path to Jco's audited `node:buffer` adapter (overridable for tests). */
    bufferModule?: string;
}

export type NodejsVfsVia = "direct" | "wasi-filesystem";
