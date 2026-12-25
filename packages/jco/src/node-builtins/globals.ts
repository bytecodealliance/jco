import { unenvModule } from "./unenv.js";
import { fileURLToPath } from "node:url";
import {
    VIRTUAL_PREFIX,
    type BuiltinContext,
    type BuiltinAdapter,
    composeBuiltins,
    virtualBuiltin,
    starReexportAdapter,
} from "./shared.js";
import { type NodeErrorGlobalsOptions, type NodeGlobalsOptions } from "./types.js";
import { CONSOLE_WIT_REQUIREMENT } from "../node-wit.js";

const ABORT_GLOBALS_SPECIFIER = "jco:node-abort-globals";

const ABORT_GLOBALS_MODULE = `${VIRTUAL_PREFIX}abort-globals`;

const ERROR_GLOBALS_SPECIFIER = "jco:node-error-globals";

const ERROR_GLOBALS_MODULE = `${VIRTUAL_PREFIX}error-globals`;

/**
 * Packages behind Jco's own adapters.
 *
 * They mention `console`, timers, `process` and `AbortSignal` on paths a component may never
 * reach, such as warnings, so a mention there does not show that the component needs the host.
 */
const RUNTIME_PACKAGES =
    /[\\/](?:jco-std|unenv|abort-controller|event-target-shim|minimatch|readable-stream|web-streams-polyfill)[\\/]/;

/** Runtime modules whose console output is only diagnostics or the portable `process` stdio. */
const OPTIONAL_CONSOLE_IMPORTERS = /[\\/](?:unenv|event-target-shim)[\\/]/;

/** Runtime modules that need timers only for `AbortSignal.timeout()` or unused fallbacks. */
const OPTIONAL_TIMER_IMPORTERS = /[\\/]unenv[\\/]|[\\/]jco-std[\\/].*[\\/]abort-fallback\.[jt]s$/;

/** The jco-std module whose `fetch` fallback imports `node:http` beside Web globals that do not. */
const WEB_GLOBALS_MODULE = /[\\/]jco-std[\\/].*[\\/]web-globals\.[jt]s$/;

const NODE_ERROR_GLOBAL_NAMES = [
    "AggregateError",
    "DOMException",
    "Error",
    "EvalError",
    "RangeError",
    "ReferenceError",
    "SuppressedError",
    "SyntaxError",
    "TypeError",
    "URIError",
] as const;

/**
 * Rolldown injection map for Node's global error constructors.
 *
 * Injection is demand-driven: if source never references one of these globals,
 * Rolldown does not include the errors module in the generated bundle.
 */
export function nodeErrorGlobals(
    options: NodeErrorGlobalsOptions = {},
): Record<string, [module: string, exportName: string]> {
    const errorsModule = options.errorsModule ?? ERROR_GLOBALS_SPECIFIER;
    return Object.fromEntries(NODE_ERROR_GLOBAL_NAMES.map((name) => [name, [errorsModule, name]]));
}

/**
 * Rolldown injection map for Node globals backed by Jco implementations.
 *
 * Web globals are supplied by the engine; Abort globals have a compatibility adapter
 * for engines with the legacy variadic AbortSignal.any implementation.
 * Rolldown includes these adapters only when their free identifiers survive bundling.
 */
export function nodeGlobals(options: NodeGlobalsOptions = {}): Record<string, [module: string, exportName: string]> {
    return {
        ...(options.webGlobals
            ? Object.fromEntries(
                  [
                      "ReadableStream",
                      "WritableStream",
                      "TransformStream",
                      "Blob",
                      "File",
                      "Headers",
                      "Response",
                      "Request",
                  ].map((name) => [name, ["jco:web-globals", name] as [string, string]]),
              )
            : {}),
        ...(options.webGlobals ? { fetch: ["jco:fetch-globals", "fetch"] as [string, string] } : {}),
        ...nodeErrorGlobals(options),
        AbortController: [options.abortGlobalsModule ?? ABORT_GLOBALS_SPECIFIER, "AbortController"],
        AbortSignal: [
            options.abortGlobalsModule ??
                (options.webGlobals ? "jco:abort-signal-host-globals" : ABORT_GLOBALS_SPECIFIER),
            "AbortSignal",
        ],
        Buffer: [options.bufferModule ?? "node:buffer", "Buffer"],
        process: [
            options.processModule ??
                (options.webGlobals ? "jco:node-process-host-globals" : "jco:node-process-globals"),
            "default",
        ],
        setImmediate: [options.timersModule ?? "node:timers", "setImmediate"],
        clearImmediate: [options.timersModule ?? "node:timers", "clearImmediate"],
        TextEncoder: ["jco:text-encoding", "TextEncoder"],
        TextDecoder: ["jco:text-encoding", "TextDecoder"],
        console: [options.webGlobals ? "jco:console-host-globals" : "jco:console-globals", "default"],
        queueMicrotask: ["jco:microtask-globals", "queueMicrotask"],
        setTimeout: ["jco:timer-globals", "setTimeout"],
        clearTimeout: ["jco:timer-globals", "clearTimeout"],
        setInterval: ["jco:timer-globals", "setInterval"],
        clearInterval: ["jco:timer-globals", "clearInterval"],
        global: ["jco:global-this", "default"],
    };
}

/** Source of the timer globals. They read the scheduler when called, so it may be linked later. */
function timerGlobals(timersModule: string, contextModule: string): string {
    return `
import timers from ${JSON.stringify(timersModule)};
import { captureAll, withCaptured } from ${JSON.stringify(contextModule)};
const scoped = timer => function(callback, ...args) {
    const captured = captureAll();
    return timer(function(...values) { return withCaptured(captured, () => Reflect.apply(callback, this, values)); }, ...args);
};
export const setTimeout = scoped(globalThis.setTimeout?.bind(globalThis) ?? timers.setTimeout);
export const clearTimeout = globalThis.clearTimeout?.bind(globalThis) ?? timers.clearTimeout;
export const setInterval = scoped(globalThis.setInterval?.bind(globalThis) ?? timers.setInterval);
export const clearInterval = globalThis.clearInterval?.bind(globalThis) ?? timers.clearInterval;
`;
}

export function createGlobalsBuiltin({ options, stdModule }: BuiltinContext): BuiltinAdapter {
    return composeBuiltins([
        // References from Jco's own runtime use a host capability only if the component links it.
        {
            resolveId(id, importer = "") {
                if (id === "jco:console-host-globals" && OPTIONAL_CONSOLE_IMPORTERS.test(importer)) {
                    return `${VIRTUAL_PREFIX}console-optional-globals`;
                }
                if (id === "jco:timer-globals" && options.hostTaskTimers && OPTIONAL_TIMER_IMPORTERS.test(importer)) {
                    return `${VIRTUAL_PREFIX}timer-optional-globals`;
                }
                if (id === "node:http" && WEB_GLOBALS_MODULE.test(importer)) {
                    return `${VIRTUAL_PREFIX}http-optional`;
                }
                if (RUNTIME_PACKAGES.test(importer)) {
                    if (id === "jco:abort-signal-host-globals") {
                        return ABORT_GLOBALS_MODULE;
                    }
                    if (id === "jco:node-process-host-globals") {
                        return `${VIRTUAL_PREFIX}process-globals`;
                    }
                }
                return null;
            },
            load(id) {
                if (id === `${VIRTUAL_PREFIX}console-optional-globals`) {
                    return `
import { linked } from "jco:host-registry";
const forward = name => (...args) => (globalThis.console ?? linked.console)?.[name](...args);
export default { error: forward("error"), log: forward("log"), warn: forward("warn") };
`;
                }
                if (id === `${VIRTUAL_PREFIX}http-optional`) {
                    return `
import { linked } from "jco:host-registry";
export default { request: (...args) => linked.http.request(...args) };
`;
                }
                return id === `${VIRTUAL_PREFIX}timer-optional-globals`
                    ? timerGlobals(
                          stdModule(options.timersModule, "timers"),
                          stdModule(undefined, "async-hooks/context"),
                      )
                    : null;
            },
        },
        virtualBuiltin(
            "jco:host-registry",
            `${VIRTUAL_PREFIX}host-registry`,
            () => "export const linked = { console: undefined, http: undefined };",
        ),
        // AbortSignal.timeout() needs a timer.
        virtualBuiltin(
            "jco:abort-signal-host-globals",
            `${VIRTUAL_PREFIX}abort-signal-host-globals`,
            () => `import "node:timers"; export { AbortSignal } from ${JSON.stringify(ABORT_GLOBALS_SPECIFIER)};`,
        ),
        // The portable process.stdout and process.stderr write to the console.
        virtualBuiltin(
            "jco:node-process-host-globals",
            `${VIRTUAL_PREFIX}process-host-globals`,
            () => `import "jco:console-host-globals"; export { default } from "jco:node-process-globals";`,
        ),
        virtualBuiltin(
            "jco:web-globals",
            `${VIRTUAL_PREFIX}web-globals`,
            () => `export * from ${JSON.stringify(stdModule(undefined, "web-globals"))};`,
        ),
        // Only fetch needs node:http, so only a reference to fetch links it.
        virtualBuiltin(
            "jco:fetch-globals",
            `${VIRTUAL_PREFIX}fetch-globals`,
            () => `
import http from "node:http";
import { linked } from "jco:host-registry";
linked.http = http;
export { fetch } from ${JSON.stringify(stdModule(undefined, "web-globals"))};
`,
        ),
        virtualBuiltin("jco:global-this", `${VIRTUAL_PREFIX}global-this`, () => "export default globalThis;"),
        virtualBuiltin("jco:timer-globals", `${VIRTUAL_PREFIX}timer-globals`, () =>
            timerGlobals("node:timers", stdModule(undefined, "async-hooks/context")),
        ),
        virtualBuiltin(
            "jco:console-globals",
            `${VIRTUAL_PREFIX}console-globals`,
            () => "export default globalThis.console;",
        ),
        {
            resolveId(id) {
                if (id !== "jco:console-host-globals") {
                    return null;
                }
                options.withRequiredWitImports?.(CONSOLE_WIT_REQUIREMENT);
                return `${VIRTUAL_PREFIX}console-host-globals`;
            },
            load(id) {
                return id === `${VIRTUAL_PREFIX}console-host-globals`
                    ? `
import fallback from ${JSON.stringify(stdModule(options.consoleModule, "console"))};
import { linked } from "jco:host-registry";
linked.console = fallback;
export default globalThis.console ?? fallback;
`
                    : null;
            },
        },
        virtualBuiltin(
            "jco:microtask-globals",
            `${VIRTUAL_PREFIX}microtask-globals`,
            () =>
                `export const queueMicrotask = globalThis.queueMicrotask?.bind(globalThis) ?? (callback => Promise.resolve().then(callback));`,
        ),
        virtualBuiltin(
            "jco:text-encoding",
            `${VIRTUAL_PREFIX}text-encoding`,
            () => `export * from ${JSON.stringify(stdModule(undefined, "text-encoding"))};`,
        ),
        {
            resolveId(id, importer) {
                // unenv's portable process initializes its stdio while the module loads.
                // Keep those streams portable too, rather than opening host TTYs during Wizer.
                // Explicit application imports of node:tty still use the capability adapter.
                if (
                    id === "node:tty" &&
                    importer === fileURLToPath(import.meta.resolve("unenv/node/internal/process/process"))
                ) {
                    return unenvModule("node:tty", options);
                }
                return null;
            },
            load: () => null,
        },
        // Dependency initialization cannot call host-backed node:process during Wizer.
        // Keep this portable global distinct from explicit imports of that API.
        virtualBuiltin("jco:node-process-globals", `${VIRTUAL_PREFIX}process-globals`, () =>
            starReexportAdapter(unenvModule("node:process", options), "process"),
        ),
        virtualBuiltin(
            ABORT_GLOBALS_SPECIFIER,
            ABORT_GLOBALS_MODULE,
            () => `export * from ${JSON.stringify(stdModule(options.abortGlobalsModule, "abort-globals"))};`,
        ),
        virtualBuiltin(
            ERROR_GLOBALS_SPECIFIER,
            ERROR_GLOBALS_MODULE,
            () => `export * from ${JSON.stringify(stdModule(options.errorsModule, "errors"))};`,
        ),
    ]);
}
