import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test, vi } from "vitest";
import { bundleComponentChunk } from "../../src/bundle.js";
import { nodeBuiltinPlugin } from "../../src/node-builtins/index.js";
import { composeBuiltins, stdModuleResolver } from "../../src/node-builtins/shared.js";
import { createPathBuiltin } from "../../src/node-builtins/path.js";
import { createProcessBuiltin } from "../../src/node-builtins/process.js";
import { withDefaultNodeCapabilities, withDefaultNodeCapabilityMap } from "../../src/cmd/transpile.js";
import * as nodeWit from "../../src/node-wit.js";
import { generateBundleImporting } from "../common.js";

/** Stands for a package installed under a builtin's bare name. */
const INSTALLED = { id: "/app/node_modules/impostor/index.js" };

/**
 * Resolve a specifier the way Rolldown would.
 *
 * A bare builtin name is only treated as a builtin when nothing else answers to it, so the
 * plugin asks the resolver first; `installed` is what that resolver finds.
 */
function resolveBare(plugin, specifier, installed = null) {
    return plugin.resolveId.call({ resolve: async () => installed }, specifier);
}

const environment = (patch = 6n, minor = 2n) => ({
    imports: [{ namespace: "wasi", package: "cli", interface: "environment", version: { major: 0n, minor, patch } }],
    exports: [],
});

const childProcess = () => ({
    imports: [
        {
            namespace: "jco",
            package: "node",
            interface: "child-process",
            version: { major: 0n, minor: 1n, patch: 0n },
        },
    ],
    exports: [],
});

const unenvAliases = {
    "node:assert": "/unenv/assert.js",
    "node:buffer": "/unenv/buffer.js",
    "node:events": "/unenv/events.js",
    "node:path": "/unenv/path.js",
    "node:querystring": "/unenv/querystring.js",
    "unenv:buffer-core": "/unenv/buffer-core.js",
};

describe.concurrent("Node builtin adapters", () => {
    test.concurrent("maps host-backed Node APIs to deny providers unless the application opts in", () => {
        expect(withDefaultNodeCapabilityMap()).toEqual({
            "jco:node/tls@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tls/node-host",
            "wasi:tls/types@0.2.0-draft": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tls/host",
            "jco:node/child-process@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/child-process/host",
            "jco:node/cluster@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/cluster/host",
            "jco:node/worker-threads@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/worker-threads/host",
            "jco:node/ffi@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/26.x.x/ffi/host",
            "jco:node/trace-events@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/trace-events/host",
            "jco:node/crypto-kdf@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/crypto/kdf/host",
            "jco:node/timers@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/timers/host",
            "jco:node/console@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/console/host",
            "jco:node/sqlite@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/sqlite/host",
            "jco:node/dgram@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/dgram/host",
            "jco:node/dns@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/dns/host",
            "jco:node/fs@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/fs/host",
            "jco:node/http@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/http/host",
            "jco:node/inspector@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/inspector/host",
            "jco:node/http2@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/http2/host",
            "jco:node/process@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/process/host",
            "jco:node/os@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/os/host",
            "jco:node/zlib@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/zlib/host",
            "jco:node/v8@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/v8/host",
            "jco:node/tty@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tty/host",
            "jco:node/wasi@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/wasi/host",
            "jco:wintertc/crypto@0.1.0": "@bytecodealliance/jco-std/wintertc/host/node/crypto",
        });
        expect(
            withDefaultNodeCapabilityMap({
                "jco:node/crypto-kdf@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/crypto/kdf/host",
                "jco:node/timers@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/timers/host",
                "jco:node/console@0.1.0": "/application/console-host.js",
                "jco:node/fs@0.1.0": "/application/fs-host.js",
                "jco:node/process@0.1.0": "/application/process-host.js",
                "jco:node/os@0.1.0": "/application/os-host.js",
            }),
        ).toEqual({
            "jco:node/tls@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tls/node-host",
            "wasi:tls/types@0.2.0-draft": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tls/host",
            "jco:node/child-process@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/child-process/host",
            "jco:node/cluster@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/cluster/host",
            "jco:node/worker-threads@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/worker-threads/host",
            "jco:node/ffi@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/26.x.x/ffi/host",
            "jco:node/trace-events@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/trace-events/host",
            "jco:node/crypto-kdf@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/crypto/kdf/host",
            "jco:node/timers@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/timers/host",
            "jco:node/console@0.1.0": "/application/console-host.js",
            "jco:node/sqlite@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/sqlite/host",
            "jco:node/dgram@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/dgram/host",
            "jco:node/dns@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/dns/host",
            "jco:node/fs@0.1.0": "/application/fs-host.js",
            "jco:node/http@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/http/host",
            "jco:node/inspector@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/inspector/host",
            "jco:node/http2@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/http2/host",
            "jco:node/process@0.1.0": "/application/process-host.js",
            "jco:node/os@0.1.0": "/application/os-host.js",
            "jco:node/zlib@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/zlib/host",
            "jco:node/v8@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/v8/host",
            "jco:node/tty@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/tty/host",
            "jco:node/wasi@0.1.0": "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/wasi/host",
            "jco:wintertc/crypto@0.1.0": "@bytecodealliance/jco-std/wintertc/host/node/crypto",
        });
    });

    test.concurrent("maps every injected jco:node host interface to a deny provider by default", () => {
        // Derive the expected keys from the WIT requirements themselves so that adding a new
        // host-backed builtin without a default deny mapping fails here instead of surfacing as an
        // unresolved import in a transpiled component.
        const map = withDefaultNodeCapabilityMap();
        const witImports = new Set(
            Object.values(nodeWit)
                .filter((value) => value && typeof value === "object" && typeof value.witImport === "string")
                .map((value) => value.witImport)
                .filter((witImport) => witImport.startsWith("jco:node/")),
        );
        expect(witImports.size).toBeGreaterThan(0);
        for (const witImport of witImports) {
            expect(map, `${witImport} must map to a deny-by-default host provider`).toHaveProperty(witImport);
        }
    });

    test.concurrent("keeps instantiation imports WIT-spelled instead of remapping them", () => {
        expect(withDefaultNodeCapabilities({ instantiation: "async" }).map).toBeUndefined();
        const explicit = withDefaultNodeCapabilities({
            instantiation: "async",
            map: { "jco:node/tls@0.1.0": "/application/tls-host.js" },
        });
        expect(explicit.map).toEqual({ "jco:node/tls@0.1.0": "/application/tls-host.js" });
        expect(explicit.asyncMode).toBe("jspi");
    });

    test.concurrent("configures custom DNS providers as JSPI imports", () => {
        const opts = withDefaultNodeCapabilities({
            map: { "jco:node/dns@0.1.0": "/application/dns-host.js" },
            asyncImports: ["application:custom/host#load"],
            asyncExports: ["selected-export"],
        });

        expect(opts.asyncMode).toBe("jspi");
        const dnsAsyncFunctions = [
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
        ];
        expect(opts.asyncImports).toEqual([
            "application:custom/host#load",
            ...dnsAsyncFunctions.map((name) => `jco:node/dns@0.1.0#${name}`),
        ]);
        expect(opts.asyncExports).toEqual(["selected-export", "*"]);
        expect(opts.map?.["jco:node/dns@0.1.0"]).toBe("/application/dns-host.js");

        withDefaultNodeCapabilities(opts);
        expect(opts.asyncImports).toHaveLength(dnsAsyncFunctions.length + 1);
        expect(opts.asyncExports).toHaveLength(2);
    });

    test.concurrent("keeps the default DNS deny provider synchronous", () => {
        const opts = withDefaultNodeCapabilities({});
        expect(opts.asyncMode).toBeUndefined();
        expect(opts.asyncImports).toBeUndefined();
        expect(opts.asyncExports).toBeUndefined();
    });

    test.each([
        ["node:fs", "/jco/node/fs.js"],
        ["node:fs/promises", "/jco/node/fs-promises.js"],
    ])("generates a host-backed adapter for %s", (specifier, expectedModule) => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            {
                fsModule: "/jco/node/fs.js",
                fsPromisesModule: "/jco/node/fs-promises.js",
            },
        );
        const id = plugin.resolveId(specifier);
        expect(id).toBe(`\0jco-node-builtin:${specifier}`);
        const source = plugin.load(id);
        expect(source).toContain(`from ${JSON.stringify(expectedModule)}`);
        expect(source).toContain("export default fs");
        expect(source).toContain("export *");
    });

    test.each(["node:fs", "node:fs/promises"])("reports the WIT capability required by %s", (specifier) => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            {
                fsModule: "/jco/node/fs.js",
                fsPromisesModule: "/jco/node/fs-promises.js",
                withRequiredWitImports,
            },
        );
        plugin.resolveId(specifier);
        generateBundleImporting(plugin, nodeWit.FS_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledOnce();
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({
                nodeSpecifier: "node:fs",
                witImport: "jco:node/fs@0.1.0",
            }),
        );
    });

    test.each(["node:path", "node:path/posix", "node:path/win32"])("generates an adapter for %s", (specifier) => {
        const plugin = nodeBuiltinPlugin(environment(), { pathFactory: "/jco/node/path.js" });
        const id = plugin.resolveId(specifier);
        expect(id).toContain("@0.2.6");
        const source = plugin.load(id);
        expect(source).toContain("jco-node-builtin:path-core@0.2.6");
        expect(source).toContain("export default path");
        expect(source).toContain("export const _makeLong = path._makeLong");
        const coreId = plugin.resolveId("\0jco-node-builtin:path-core@0.2.6");
        const core = plugin.load(coreId);
        expect(core).toContain('from "wasi:cli/environment@0.2.6"');
        expect(core).toContain('from "/jco/node/path.js"');
    });

    test.each(["node:path", "node:path/posix", "node:path/win32"])(
        "generates a P3 environment adapter for %s without injecting P2 imports",
        (specifier) => {
            const withRequiredWitImports = vi.fn();
            const plugin = nodeBuiltinPlugin(environment(0n, 3n), {
                pathFactory: "/jco/p3/path.js",
                withRequiredWitImports,
            });
            const id = plugin.resolveId(specifier);
            expect(id).toBe(`\0jco-node-builtin:${specifier}@0.3.0`);
            expect(plugin.load(id)).toContain("jco-node-builtin:path-core@0.3.0");
            const core = plugin.load(plugin.resolveId("\0jco-node-builtin:path-core@0.3.0"));
            expect(core).toContain(
                'import { getInitialCwd as initialCwd, getEnvironment } from "wasi:cli/environment@0.3.0"',
            );
            expect(core).toContain('from "/jco/p3/path.js"');
            expect(core).toContain("createPath({ initialCwd: () => initialCwd() ?? undefined, getEnvironment })");
            expect(withRequiredWitImports).not.toHaveBeenCalled();
        },
    );

    test.each(["node:assert", "node:assert/strict"])("generates a capability-free adapter for %s", (specifier) => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { assertModule: "/jco/node/assert.js", unenvAliases },
        );
        const id = plugin.resolveId(specifier);
        expect(id).toBe(`\0jco-node-builtin:${specifier}`);
        expect(plugin.load(id)).toEqual(expect.any(String));
    });

    test.concurrent("generates a capability-free adapter for node:string_decoder", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { stringDecoderModule: "/jco/node/string-decoder.js", withRequiredWitImports },
        );
        const id = plugin.resolveId("node:string_decoder");
        expect(id).toBe("\0jco-node-builtin:node:string_decoder");
        expect(plugin.load(id)).toContain('from "/jco/node/string-decoder.js"');
        expect(plugin.load(id)).toContain("export { StringDecoder }");
        expect(plugin.load(id)).toContain("export default stringDecoder");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("readline adapters are capability-free and support narrow overrides", () => {
        const requirements = [];
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            {
                readlineModule: "test:readline",
                readlinePromisesModule: "test:readline-promises",

                withRequiredWitImports: (requirement) => requirements.push(requirement),
            },
        );
        for (const [specifier, module] of [
            ["node:readline", "test:readline"],
            ["node:readline/promises", "test:readline-promises"],
        ]) {
            const id = plugin.resolveId(specifier);
            expect(id).toBe(`\0jco-node-builtin:${specifier}`);
            expect(plugin.load(id)).toContain(JSON.stringify(module));
        }
        expect(requirements).toEqual([]);
        expect(plugin.resolveId("readline")).toBeNull();
        expect(plugin.resolveId("readline/promises")).toBeNull();
    });

    test.concurrent("generates a host-backed adapter for node:tty and reports its WIT requirement", async () => {
        const requirements = [];
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { ttyModule: "test:tty", withRequiredWitImports: (requirement) => requirements.push(requirement) },
        );
        const id = plugin.resolveId("node:tty");
        expect(id).toBe("\0jco-node-builtin:node:tty");
        generateBundleImporting(plugin, nodeWit.TTY_WIT_REQUIREMENT);
        expect(requirements).toEqual([nodeWit.TTY_WIT_REQUIREMENT]);
        expect(nodeWit.TTY_WIT_REQUIREMENT.dependencySources.map((source) => source.split(/[\\/]/).at(-1))).toEqual([
            "types.wit",
            "tty.wit",
        ]);
        const source = plugin.load(id);
        expect(source).toContain('from "test:tty"');
        expect(source).toContain("export default tty");
        expect(source).toContain('export * from "test:tty"');
        expect(await resolveBare(plugin, "tty")).toBe(id);
        expect(await resolveBare(plugin, "tty", INSTALLED)).toBeNull();
    });

    test.concurrent("generates a host-backed adapter for node:wasi and reports its WIT requirement", () => {
        const requirements = [];
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { wasiModule: "test:wasi", withRequiredWitImports: (requirement) => requirements.push(requirement) },
        );
        const id = plugin.resolveId("node:wasi");
        expect(id).toBe("\0jco-node-builtin:node:wasi");
        generateBundleImporting(plugin, nodeWit.WASI_WIT_REQUIREMENT);
        expect(requirements).toEqual([nodeWit.WASI_WIT_REQUIREMENT]);
        expect(nodeWit.WASI_WIT_REQUIREMENT.witImport).toBe("jco:node/wasi@0.1.0");
        expect(nodeWit.WASI_WIT_REQUIREMENT.dependencySources.map((source) => source.split(/[\\/]/).at(-1))).toEqual([
            "types.wit",
            "wasi.wit",
        ]);
        const source = plugin.load(id);
        expect(source).toContain('from "test:wasi"');
        expect(source).toContain("export default wasi");
        expect(source).toContain('export * from "test:wasi"');
        expect(plugin.resolveId("wasi")).toBeNull();
    });

    test.concurrent("generates a capability-free adapter for node:repl", () => {
        const requirements = [];
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { replModule: "test:repl", withRequiredWitImports: (requirement) => requirements.push(requirement) },
        );
        const id = plugin.resolveId("node:repl");
        expect(id).toBe("\0jco-node-builtin:node:repl");
        const source = plugin.load(id);
        expect(source).toContain('from "test:repl"');
        expect(source).toContain("export default repl");
        expect(source).toContain('export * from "test:repl"');
        expect(requirements).toEqual([]);
        expect(plugin.resolveId("repl")).toBeNull();
    });

    test.concurrent("resolves the bare string_decoder specifier only when nothing is installed under that name", async () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] });
        expect(await resolveBare(plugin, "string_decoder", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "string_decoder")).toBe("\0jco-node-builtin:node:string_decoder");
    });

    test.concurrent("loads the Errors globals module lazily", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { errorsModule: "/jco/node/errors.js" });
        const id = plugin.resolveId("jco:node-error-globals");
        expect(id).toBe("\0jco-node-builtin:error-globals");
        expect(plugin.load(id)).toBe('export * from "/jco/node/errors.js";');
    });

    test.concurrent("generates an adapter for node:child_process when its capability is imported", () => {
        const plugin = nodeBuiltinPlugin(childProcess(), { childProcessModule: "/jco/node/child-process.js" });
        const id = plugin.resolveId("node:child_process");
        expect(id).toBe("\0jco-node-builtin:node:child_process");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/child-process.js"');
        expect(source).toContain("spawnSync");
    });

    test.concurrent("generates a capability-free adapter for node:module", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { moduleModule: "/jco/node/module.js" });
        const id = plugin.resolveId("node:module");
        expect(id).toBe("\0jco-node-builtin:node:module");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/module.js"');
        expect(source).toContain("createRequire");
        expect(source).toContain("SourceMap");
    });

    test.concurrent("node:module requires no WIT capability", () => {
        // Nothing reaches a host: what works is computation, and what does not is unimplementable
        // rather than unprovisioned.
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { moduleModule: "/jco/node/module.js", withRequiredWitImports },
        );
        plugin.resolveId("node:module");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("resolves bare module when no installed package shadows it", async () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { moduleModule: "/jco/node/module.js" });
        expect(await resolveBare(plugin, "module", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "module")).toBe("\0jco-node-builtin:node:module");
    });

    test.concurrent("generates a host-backed adapter for node:ffi", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { ffiModule: "/jco/node/ffi.js" });
        const id = plugin.resolveId("node:ffi");
        expect(id).toBe("\0jco-node-builtin:node:ffi");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/ffi.js"');
        expect(source).toContain("DynamicLibrary");
        expect(source).toContain("dlopen");
    });

    test.concurrent("reports the WIT capability required by node:ffi", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { ffiModule: "/jco/node/ffi.js", withRequiredWitImports },
        );
        plugin.resolveId("node:ffi");
        generateBundleImporting(plugin, nodeWit.FFI_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({ nodeSpecifier: "node:ffi", witImport: "jco:node/ffi@0.1.0" }),
        );
    });

    test.concurrent("does not intercept the bare ffi specifier", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { ffiModule: "/jco/node/ffi.js" });
        expect(plugin.resolveId("ffi")).toBeNull();
    });

    test.concurrent("generates a host-backed adapter for node:inspector", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { inspectorModule: "/jco/node/inspector.js" });
        const id = plugin.resolveId("node:inspector");
        expect(id).toBe("\0jco-node-builtin:node:inspector");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/inspector.js"');
        expect(source).toContain("Session");
        expect(source).toContain("NetworkResources");
    });

    test.concurrent("generates a shared-core adapter for node:inspector/promises", () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { inspectorPromisesModule: "/jco/node/inspector-promises.js" },
        );
        const id = plugin.resolveId("node:inspector/promises");
        expect(id).toBe("\0jco-node-builtin:node:inspector/promises");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/inspector-promises.js"');
        expect(source).toContain("Session");
    });

    test.concurrent("resolves the callbacks virtual to the base inspector module", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { inspectorModule: "/jco/node/inspector.js" });
        const id = plugin.resolveId("jco:node-inspector-callbacks");
        expect(id).toBe("\0jco-node-builtin:inspector-callbacks");
        const source = plugin.load(id);
        expect(source).toContain("inspectorCallbacks");
        expect(source).toContain('from "/jco/node/inspector.js"');
    });

    test.concurrent("reports the WIT import and export required by node:inspector", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { inspectorModule: "/jco/node/inspector.js", withRequiredWitImports },
        );
        plugin.resolveId("node:inspector");
        generateBundleImporting(plugin, nodeWit.INSPECTOR_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({
                nodeSpecifier: "node:inspector",
                witImport: "jco:node/inspector@0.1.0",
                witExport: "jco:node/inspector-callbacks@0.1.0",
            }),
        );
    });

    test.concurrent("node:inspector/promises reports the same capability under its own specifier", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { inspectorPromisesModule: "/jco/node/inspector-promises.js", withRequiredWitImports },
        );
        plugin.resolveId("node:inspector/promises");
        generateBundleImporting(plugin, nodeWit.INSPECTOR_PROMISES_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({
                nodeSpecifier: "node:inspector/promises",
                witImport: "jco:node/inspector@0.1.0",
                witExport: "jco:node/inspector-callbacks@0.1.0",
            }),
        );
    });

    test.concurrent("does not intercept the bare inspector specifier", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { inspectorModule: "/jco/node/inspector.js" });
        expect(plugin.resolveId("inspector")).toBeNull();
    });

    test.concurrent("generates an adapter for node:domain that refuses at runtime", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { domainModule: "/jco/node/domain.js" });
        const id = plugin.resolveId("node:domain");
        expect(id).toBe("\0jco-node-builtin:node:domain");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/domain.js"');
        expect(source).toContain("createDomain");
    });

    test.concurrent("node:domain requires no WIT capability", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { domainModule: "/jco/node/domain.js", withRequiredWitImports },
        );
        plugin.resolveId("node:domain");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("resolves the bare domain specifier only when nothing is installed under that name", async () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { domainModule: "/jco/node/domain.js" });
        expect(await resolveBare(plugin, "domain", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "domain")).toBe("\0jco-node-builtin:node:domain");
    });

    test.concurrent("generates a capability-free adapter for node:diagnostics_channel", () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { diagnosticsChannelModule: "/jco/node/diagnostics-channel.js" },
        );
        const id = plugin.resolveId("node:diagnostics_channel");
        expect(id).toBe("\0jco-node-builtin:node:diagnostics_channel");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/diagnostics-channel.js"');
        expect(source).toContain("tracingChannel");
    });

    test.concurrent("node:diagnostics_channel requires no WIT capability", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { diagnosticsChannelModule: "/jco/node/diagnostics-channel.js", withRequiredWitImports },
        );
        plugin.resolveId("node:diagnostics_channel");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("resolves the bare diagnostics_channel specifier only when nothing is installed under that name", async () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { diagnosticsChannelModule: "/jco/node/diagnostics-channel.js" },
        );
        expect(await resolveBare(plugin, "diagnostics_channel", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "diagnostics_channel")).toBe("\0jco-node-builtin:node:diagnostics_channel");
    });

    test.concurrent("generates a capability-free adapter for node:async_hooks", () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { asyncHooksModule: "/jco/node/async-hooks.js" },
        );
        const id = plugin.resolveId("node:async_hooks");
        expect(id).toBe("\0jco-node-builtin:node:async_hooks");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/async-hooks.js"');
        expect(source).toContain("AsyncLocalStorage");
    });

    test.concurrent("node:async_hooks requires no WIT capability", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { asyncHooksModule: "/jco/node/async-hooks.js", withRequiredWitImports },
        );
        plugin.resolveId("node:async_hooks");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("resolves the bare async_hooks specifier only when nothing is installed under that name", async () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { asyncHooksModule: "/jco/node/async-hooks.js" },
        );
        expect(await resolveBare(plugin, "async_hooks", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "async_hooks")).toBe("\0jco-node-builtin:node:async_hooks");
    });

    test.concurrent("generates an adapter for node:cluster", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { clusterModule: "/jco/node/cluster.js" });
        const id = plugin.resolveId("node:cluster");
        expect(id).toBe("\0jco-node-builtin:node:cluster");
        const source = plugin.load(id);
        expect(source).toContain('from "/jco/node/cluster.js"');
        expect(source).toContain("export default cluster");
        expect(source).toContain("SCHED_RR");
    });

    test.concurrent("reports the WIT capability required by node:cluster", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { clusterModule: "/jco/node/cluster.js", withRequiredWitImports },
        );
        expect(plugin.resolveId("node:cluster")).toBe("\0jco-node-builtin:node:cluster");
        generateBundleImporting(plugin, nodeWit.CLUSTER_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledOnce();
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({
                nodeSpecifier: "node:cluster",
                witImport: "jco:node/cluster@0.1.0",
            }),
        );
    });

    test.concurrent("resolves the bare cluster specifier only when nothing is installed under that name", async () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { clusterModule: "/jco/node/cluster.js" });
        expect(await resolveBare(plugin, "cluster", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "cluster")).toBe("\0jco-node-builtin:node:cluster");
    });

    test.concurrent("reports the WIT capability required by node:child_process", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            {
                childProcessModule: "/jco/node/child-process.js",
                withRequiredWitImports,
            },
        );
        expect(plugin.resolveId("node:child_process")).toBe("\0jco-node-builtin:node:child_process");
        generateBundleImporting(plugin, nodeWit.CHILD_PROCESS_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledOnce();
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({
                nodeSpecifier: "node:child_process",
                witImport: "jco:node/child-process@0.1.0",
            }),
        );
    });

    test.concurrent("generates an explicitly host-backed node:console adapter", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { consoleModule: "/jco/node/console.js" });
        const id = plugin.resolveId("node:console");
        expect(id).toBe("\0jco-node-builtin:node:console");
        const source = plugin.load(id);
        expect(source).toContain("export default console");
        expect(source).toContain("Console,");
        expect(source).toContain('from "/jco/node/console.js"');
    });

    test.concurrent("generates an explicitly host-backed node:os adapter", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { osModule: "/jco/node/os.js" });
        const id = plugin.resolveId("node:os");
        expect(id).toBe("\0jco-node-builtin:node:os");
        const source = plugin.load(id);
        expect(source).toContain("export default os");
        expect(source).toContain("availableParallelism,");
        expect(source).toContain('from "/jco/node/os.js"');
    });

    test.concurrent("reports the WIT capability required by node:os", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { osModule: "/jco/node/os.js", withRequiredWitImports },
        );
        expect(plugin.resolveId("node:os")).toBe("\0jco-node-builtin:node:os");
        generateBundleImporting(plugin, nodeWit.OS_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledOnce();
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({ nodeSpecifier: "node:os", witImport: "jco:node/os@0.1.0" }),
        );
    });

    // https://github.com/bytecodealliance/jco/issues/2577
    describe("WIT imports required by an overridden node:os", () => {
        const OS_EXPORTS = [
            "EOL",
            "arch",
            "availableParallelism",
            "constants",
            "cpus",
            "devNull",
            "endianness",
            "freemem",
            "getPriority",
            "homedir",
            "hostname",
            "loadavg",
            "machine",
            "networkInterfaces",
            "platform",
            "release",
            "setPriority",
            "tmpdir",
            "totalmem",
            "type",
            "uptime",
            "userInfo",
            "version",
        ];

        /** Bundle an application importing node:os from two modules, backed by `osModuleSource`. */
        async function bundleWithOsModule(osModuleSource, options = {}) {
            const root = await mkdtemp(join(tmpdir(), "jco-os-override-"));
            try {
                const osModule = join(root, "os-override.js");
                await writeFile(osModule, osModuleSource);
                await writeFile(
                    join(root, "helper.js"),
                    'import { EOL } from "node:os";\nexport const lineEnding = () => EOL;\n',
                );
                await writeFile(
                    join(root, "entry.js"),
                    [
                        'import os from "node:os";',
                        'import { arch } from "node:os";',
                        'import { lineEnding } from "./helper.js";',
                        "export const run = () => os.platform() + arch() + lineEnding();",
                        "",
                    ].join("\n"),
                );
                return await bundleComponentChunk(join(root, "entry.js"), {
                    plugins: [nodeBuiltinPlugin({ imports: [], exports: [] }, { osModule, ...options })],
                });
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        }

        /** An os module that answers every call itself. */
        const selfContained = [
            "const value = () => 'static';",
            ...OS_EXPORTS.map((name) => `export const ${name} = value;`),
            `export default { ${OS_EXPORTS.join(", ")} };`,
            "",
        ].join("\n");

        /** An os module that still reaches the host interface. */
        const hostBacked = [
            'import { platform as hostPlatform } from "jco:node/os@0.1.0";',
            "const value = () => hostPlatform();",
            ...OS_EXPORTS.map((name) => `export const ${name} = value;`),
            `export default { ${OS_EXPORTS.join(", ")} };`,
            "",
        ].join("\n");

        test("reports nothing when the override needs no host capability", async () => {
            const withRequiredWitImports = vi.fn();
            const chunk = await bundleWithOsModule(selfContained, { withRequiredWitImports });
            expect(chunk.imports).toEqual([]);
            expect(withRequiredWitImports).not.toHaveBeenCalled();
        });

        test("reports the import once when the override still uses the host interface", async () => {
            const withRequiredWitImports = vi.fn();
            const chunk = await bundleWithOsModule(hostBacked, { withRequiredWitImports });
            expect(chunk.imports).toEqual(["jco:node/os@0.1.0"]);
            expect(withRequiredWitImports).toHaveBeenCalledExactlyOnceWith(nodeWit.OS_WIT_REQUIREMENT);
        });

        test("keeps reporting through the deprecated onWitRequirement option", async () => {
            const onWitRequirement = vi.fn();
            await bundleWithOsModule(hostBacked, { onWitRequirement });
            expect(onWitRequirement).toHaveBeenCalledExactlyOnceWith(nodeWit.OS_WIT_REQUIREMENT);

            const unused = vi.fn();
            await bundleWithOsModule(selfContained, { onWitRequirement: unused });
            expect(unused).not.toHaveBeenCalled();
        });
    });

    test.concurrent("resolves bare os when no package shadows it", async () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { osModule: "/jco/node/os.js" });
        expect(await resolveBare(plugin, "os", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "os")).toBe("\0jco-node-builtin:node:os");
    });

    test.each([
        ["node:dns", "/jco/node/dns.js"],
        ["node:dns/promises", "/jco/node/dns-promises.js"],
    ])("generates a host-backed adapter for %s", (specifier, module) => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { dnsModule: "/jco/node/dns.js", dnsPromisesModule: "/jco/node/dns-promises.js" },
        );
        const id = plugin.resolveId(specifier);
        expect(id).toBe(`\0jco-node-builtin:${specifier}`);
        expect(plugin.load(id)).toContain(`from \"${module}\"`);
    });

    test.each(["node:dns", "node:dns/promises"])("reports the WIT capability required by %s", (specifier) => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { dnsModule: "/jco/node/dns.js", dnsPromisesModule: "/jco/node/dns-promises.js", withRequiredWitImports },
        );
        expect(plugin.resolveId(specifier)).toBe(`\0jco-node-builtin:${specifier}`);
        generateBundleImporting(plugin, nodeWit.DNS_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({ nodeSpecifier: specifier, witImport: "jco:node/dns@0.1.0" }),
        );
    });

    test.concurrent("layers audited unenv modules below Jco overrides", () => {
        const plugin = nodeBuiltinPlugin(environment(), {
            assertModule: "/jco/node/assert.js",
            pathFactory: "/jco/node/path.js",
            unenvAliases,
        });

        expect(plugin.resolveId("node:assert")).toBe("\0jco-node-builtin:node:assert");
        expect(plugin.resolveId("node:path")).toBe("\0jco-node-builtin:node:path@0.2.6");
        expect(plugin.resolveId("node:buffer")).toBe("\0jco-node-builtin:node:buffer");
        expect(plugin.resolveId("node:querystring")).toBe("\0jco-node-builtin:node:querystring");
        expect(plugin.load("\0jco-node-builtin:node:buffer")).toEqual(expect.any(String));
        expect(plugin.load("\0jco-node-builtin:node:querystring")).toEqual(expect.any(String));
    });

    test.concurrent("layers jco-std's entry points over unenv's emitter for node:events", () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { unenvAliases, eventsModule: "/jco/node/events.js" },
        );
        expect(plugin.resolveId("node:events")).toBe("\0jco-node-builtin:node:events");
        const source = plugin.load("\0jco-node-builtin:node:events");
        // unenv supplies the emitter; jco-std supplies the three module-level functions unenv
        // ships as stubs, and those exports have to shadow the star re-export to take effect.
        expect(source).toContain("/unenv/events.js");
        expect(source).toContain("/jco/node/events.js");
        expect(source).toContain("export * from");
        for (const name of ["getMaxListeners", "listenerCount", "setMaxListeners"]) {
            expect(source).toContain(`export const ${name} = completed.${name};`);
        }
    });

    test.concurrent("reports a missing unenv emitter for node:events", () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { unenvAliases: {}, eventsModule: "/jco/node/events.js" },
        );
        expect(() => plugin.load("\0jco-node-builtin:node:events")).toThrow(/audited builtin node:events/);
    });

    test.concurrent("node:events requires no WIT capability", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { unenvAliases, eventsModule: "/jco/node/events.js", withRequiredWitImports },
        );
        expect(plugin.resolveId("node:events")).toBe("\0jco-node-builtin:node:events");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("resolves the bare events specifier only when nothing is installed under that name", async () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { unenvAliases });
        expect(await resolveBare(plugin, "events", INSTALLED)).toBeNull();
        expect(await resolveBare(plugin, "events")).toBe("\0jco-node-builtin:node:events");
    });

    test.concurrent.each([
        ["node:stream", "/jco/node/stream.js", "streamModule"],
        ["node:stream/promises", "/jco/node/stream-promises.js", "streamPromisesModule"],
        ["node:stream/consumers", "/jco/node/stream-consumers.js", "streamConsumersModule"],
        ["node:stream/iter", "/jco/node/stream-iter.js", "streamIterModule"],
    ])("generates a capability-free adapter for %s", (specifier, module, option) => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { [option]: module, withRequiredWitImports });
        const id = plugin.resolveId(specifier);
        expect(id).toBe(`\0jco-node-builtin:${specifier}`);
        const source = plugin.load(id);
        expect(source).toContain(`from \"${module}\"`);
        expect(source).toContain("export default streamModule");
        expect(source).toContain("export * from");
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent.each(["stream/consumers", "stream/iter"])(
        "does not intercept the legacy bare %s specifier",
        (specifier) => {
            const plugin = nodeBuiltinPlugin({ imports: [], exports: [] });
            expect(plugin.resolveId(specifier)).toBeNull();
        },
    );

    test.concurrent("resolves audited unenv modules without unrelated WASI capabilities", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { unenvAliases });
        expect(plugin.resolveId("node:buffer")).toBe("\0jco-node-builtin:node:buffer");
        expect(plugin.resolveId("node:querystring")).toBe("\0jco-node-builtin:node:querystring");
    });

    test.concurrent("reports missing transitive unenv implementations", () => {
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            {
                unenvAliases: {
                    "node:buffer": "/unenv/buffer.js",
                    "node:querystring": "/unenv/querystring.js",
                },
            },
        );
        expect(plugin.resolveId("node:querystring")).toBe("\0jco-node-builtin:node:querystring");
        expect(() => plugin.load("\0jco-node-builtin:unenv-buffer-core")).toThrow(/audited builtin unenv:buffer-core/);
    });

    test.concurrent("leaves an installed package ahead of the builtin of the same name", async () => {
        const plugin = nodeBuiltinPlugin(environment(), { pathFactory: "/jco/node/path.js" });
        for (const specifier of [
            "path",
            "assert",
            "assert/strict",
            "buffer",
            "querystring",
            "fs",
            "console",
            "dns",
            "dns/promises",
            "string_decoder",
            "os",
            "perf_hooks",
        ]) {
            expect(await resolveBare(plugin, specifier, INSTALLED), specifier).toBeNull();
        }
    });

    test.concurrent("ignores specifiers that name no builtin", async () => {
        const plugin = nodeBuiltinPlugin(environment(), { pathFactory: "/jco/node/path.js" });
        expect(plugin.resolveId("node:errors")).toBeNull();
        expect(await resolveBare(plugin, "errors")).toBeNull();
        expect(await resolveBare(plugin, "./local.js")).toBeNull();
    });

    test.concurrent("adds the environment capability node:path needs when the world lacks it", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { pathFactory: "/jco/node/path.js", withRequiredWitImports },
        );
        expect(plugin.resolveId("./local.js")).toBeNull();
        // `node:path` is usually reached through a dependency, so the import is added the way
        // every other builtin's is rather than asking the author to write it themselves.
        expect(plugin.resolveId("node:path")).toBe("\0jco-node-builtin:node:path@0.2.12");
        generateBundleImporting(plugin, nodeWit.PATH_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({ witImport: "wasi:cli/environment@0.2.12" }),
        );
    });

    test.concurrent("API adapters compose in either order without claiming each other's modules", () => {
        for (const factories of [
            [createPathBuiltin, createProcessBuiltin],
            [createProcessBuiltin, createPathBuiltin],
        ]) {
            const withRequiredWitImports = vi.fn();
            const context = {
                stdModule: stdModuleResolver("0.2.x"),
                worldMetadata: { imports: [], exports: [] },
                options: { processModule: "/custom/process.js", withRequiredWitImports },
            };
            const adapter = composeBuiltins(factories.map((create) => create(context)));
            const id = adapter.resolveId("node:process");
            expect(adapter.load(id)).toContain('from "/custom/process.js"');
            expect(withRequiredWitImports).toHaveBeenCalledExactlyOnceWith(nodeWit.PROCESS_WIT_REQUIREMENT);
            expect(adapter.load("\0jco-node-builtin:unknown")).toBeNull();
            expect(adapter.resolveId("./unrelated.js")).toBeNull();
            expect(adapter.resolveId("node:path")).toBe("\0jco-node-builtin:node:path@0.2.12");
        }
    });

    test.concurrent("rejects ambiguous environment versions", () => {
        const metadata = environment();
        metadata.imports.push(environment(3n).imports[0]);
        const plugin = nodeBuiltinPlugin(metadata, { pathFactory: "/jco/node/path.js" });
        expect(() => plugin.resolveId("node:path")).toThrow(/multiple wasi:cli\/environment/);
    });

    test.each([
        [environment(), environment(0n, 3n)],
        [environment(0n, 3n), environment(1n, 3n)],
    ])("rejects ambiguous P3 environment versions", (first, second) => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [...first.imports, ...second.imports], exports: [] },
            { pathFactory: "/jco/p3/path.js", withRequiredWitImports },
        );
        expect(() => plugin.resolveId("node:path")).toThrow(/multiple wasi:cli\/environment/);
        expect(withRequiredWitImports).not.toHaveBeenCalled();
    });

    test.concurrent("reports the WIT capability required by node:console", () => {
        const withRequiredWitImports = vi.fn();
        const plugin = nodeBuiltinPlugin(
            { imports: [], exports: [] },
            { consoleModule: "/jco/node/console.js", withRequiredWitImports },
        );
        expect(plugin.resolveId("node:console")).toBe("\0jco-node-builtin:node:console");
        generateBundleImporting(plugin, nodeWit.CONSOLE_WIT_REQUIREMENT);
        expect(withRequiredWitImports).toHaveBeenCalledOnce();
        expect(withRequiredWitImports).toHaveBeenCalledWith(
            expect.objectContaining({
                nodeSpecifier: "node:console",
                witImport: "jco:node/console@0.1.0",
            }),
        );
    });
});

test.concurrent.each(["stream", "stream/promises"])(
    "resolves bare %s through the current stream implementation",
    async (specifier) => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] }, { streamModule: "/current/stream.js" });
        const result = await plugin.resolveId.call({ resolve: async () => null }, specifier);
        expect(result).toBe(
            specifier === "stream" ? "\0jco-node-builtin:commonjs-stream" : "\0jco-node-builtin:node:stream/promises",
        );
        expect(
            await plugin.resolveId.call({ resolve: async () => ({ id: "/installed/stream.js" }) }, specifier),
        ).toBeNull();
    },
);
