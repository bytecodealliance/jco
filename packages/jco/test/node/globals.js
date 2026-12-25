import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WASIShim } from "@bytecodealliance/preview2-shim/instantiation";
import * as consoleHost from "../../../jco-std/dist/wasi/0.2.x/node/24.x.x/console-host.js";

import { assert, describe, expect, suite, test } from "vitest";

import { bundleComponentChunk, bundleComponentSource } from "../../src/bundle.js";
import { nodeBuiltinPlugin, nodeGlobals } from "../../src/node-builtins/index.js";
import { componentizeFixture, getTmpDir, setupAsyncTest } from "../helpers.js";

const EXPECTED_REPORT = {
    abort: true,
    abortCases: {
        reasonIdentity: true,
        thrownIdentity: true,
        dependencyOrder: true,
        oneEvent: true,
        alreadyAborted: true,
        nested: true,
        empty: true,
        defaultReason: true,
        timeout: true,
        invalidInputs: true,
        invalidReceiver: true,
        nativeIdentity: true,
    },
    base64: true,
    blob: true,
    buffer: true,
    byteLengthQueuingStrategy: true,
    compression: true,
    console: true,
    countQueuingStrategy: true,
    crypto: true,
    customEvent: true,
    domException: true,
    event: true,
    eventTarget: true,
    fetch: true,
    file: true,
    formData: true,
    headers: true,
    performance: true,
    queueMicrotask: true,
    readableByteStreamController: true,
    readableStream: true,
    readableStreamByob: true,
    structuredClone: true,
    textCodec: true,
    timers: true,
    transformStream: true,
    url: true,
    // Update this capability expectation and add execution coverage when the engine supports it.
    wasm: false,
    writableStream: true,
};

async function writeInjectionModules(root) {
    const errors = join(root, "errors.js");
    const buffer = join(root, "buffer.js");
    await writeFile(
        errors,
        [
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
        ]
            .map((name) => `export const ${name} = globalThis.${name};`)
            .join("\n"),
    );
    await writeFile(
        buffer,
        "globalThis.__BUFFER_GLOBAL_MARKER__ = true; export class Buffer { static from(value) { return { toString: () => value }; } }",
    );
    return { buffer, errors };
}

suite("Node globals", () => {
    test.concurrent("does not invent a globals builtin module", () => {
        const plugin = nodeBuiltinPlugin({ imports: [], exports: [] });

        expect(plugin.resolveId("node:globals")).toBeNull();
        expect(plugin.resolveId("globals")).toBeNull();
    });

    test.concurrent("maps only globals backed by Jco implementations", () => {
        expect(
            nodeGlobals({ bufferModule: "/buffer.js", errorsModule: "/errors.js", abortGlobalsModule: "/abort.js" }),
        ).toEqual({
            AbortController: ["/abort.js", "AbortController"],
            AbortSignal: ["/abort.js", "AbortSignal"],
            AggregateError: ["/errors.js", "AggregateError"],
            Buffer: ["/buffer.js", "Buffer"],
            DOMException: ["/errors.js", "DOMException"],
            Error: ["/errors.js", "Error"],
            EvalError: ["/errors.js", "EvalError"],
            RangeError: ["/errors.js", "RangeError"],
            ReferenceError: ["/errors.js", "ReferenceError"],
            SuppressedError: ["/errors.js", "SuppressedError"],
            SyntaxError: ["/errors.js", "SyntaxError"],
            TypeError: ["/errors.js", "TypeError"],
            URIError: ["/errors.js", "URIError"],
            // Node globals the engine does not supply, which package code uses without importing.
            setImmediate: ["node:timers", "setImmediate"],
            clearImmediate: ["node:timers", "clearImmediate"],
            process: ["jco:node-process-globals", "default"],
            TextEncoder: ["jco:text-encoding", "TextEncoder"],
            TextDecoder: ["jco:text-encoding", "TextDecoder"],
            console: ["jco:console-globals", "default"],
            queueMicrotask: ["jco:microtask-globals", "queueMicrotask"],
            setTimeout: ["jco:timer-globals", "setTimeout"],
            clearTimeout: ["jco:timer-globals", "clearTimeout"],
            setInterval: ["jco:timer-globals", "setInterval"],
            clearInterval: ["jco:timer-globals", "clearInterval"],
            global: ["jco:global-this", "default"],
        });
    });

    test.each([
        ["export const value = new AbortController();", true],
        ["export const value = AbortSignal.any([]);", true],
        ["export const value = 24;", false],
        ["class AbortSignal {} export const value = new AbortSignal();", false],
    ])("loads Abort compatibility only for free global references: %s", async (entrySource, included) => {
        const root = await getTmpDir();
        const entry = join(root, "entry.js");
        const abortGlobalsModule = join(root, "abort.js");
        await writeFile(entry, entrySource);
        await writeFile(
            abortGlobalsModule,
            "globalThis.__ABORT_GLOBAL_MARKER__ = true; export const AbortController = globalThis.AbortController; export const AbortSignal = globalThis.AbortSignal;",
        );
        const source = await bundleComponentSource(entry, { inject: nodeGlobals({ abortGlobalsModule }) });
        expect(source.includes("__ABORT_GLOBAL_MARKER__")).toBe(included);
    });

    test.concurrent("injects Buffer when its free identifier is used", async () => {
        const root = await getTmpDir();
        const entry = join(root, "entry.js");
        const modules = await writeInjectionModules(root);
        await writeFile(entry, 'export const value = Buffer.from("value").toString();');

        const source = await bundleComponentSource(entry, {
            inject: nodeGlobals({ bufferModule: modules.buffer, errorsModule: modules.errors }),
        });

        assert.include(source, "__BUFFER_GLOBAL_MARKER__");
    });

    test.concurrent("initializes the injected process without a host TTY capability", async () => {
        const root = await getTmpDir();
        const entry = join(root, "entry.js");
        await writeFile(entry, "export const value = [process.cwd(), process.stdout.isTTY, process.stderr.isTTY];");
        const requirements = [];
        const source = await bundleComponentSource(entry, {
            inject: nodeGlobals(),
            plugins: [
                nodeBuiltinPlugin(
                    { imports: [], exports: [] },
                    { withRequiredWitImports: (requirement) => requirements.push(requirement) },
                ),
            ],
        });
        expect(requirements).toEqual([]);
        const buffer = globalThis.Buffer;
        try {
            const { value } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
            expect(value).toEqual(["/", false, false]);
        } finally {
            globalThis.Buffer = buffer;
        }
    });

    describe("host imports of an engine without its own Web globals", () => {
        const CONSOLE = "jco:node/console@0.1.0";
        const HTTP = "jco:node/http@0.1.0";
        const TIMERS = "jco:node/timers@0.1.0";

        test.concurrent.each([
            ["Buffer", 'Buffer.from("a")', []],
            ["Blob", 'new Blob(["a"]).stream()', []],
            ["Response", 'new Response("a", { headers: new Headers() })', []],
            ["AbortController", "new AbortController()", []],
            ["console", "() => console.log(1)", [CONSOLE]],
            ["process.stdout", "() => process.stdout.write('a')", [CONSOLE]],
            ["setTimeout", "() => setTimeout(() => {}, 1)", [TIMERS]],
            ["AbortSignal.timeout", "() => AbortSignal.timeout(1)", [TIMERS]],
            ["fetch", "() => fetch('http://localhost')", [HTTP, TIMERS]],
        ])("%s", async (_name, expression, expected) => {
            const root = await getTmpDir();
            const entry = join(root, "entry.js");
            await writeFile(entry, `export const value = ${expression};`);
            const requirements = new Set();
            const { imports } = await bundleComponentChunk(entry, {
                inject: nodeGlobals({ webGlobals: true }),
                plugins: [
                    nodeBuiltinPlugin(
                        { imports: [], exports: [] },
                        {
                            hostTaskTimers: true,
                            withRequiredWitImports: ({ witImport }) => requirements.add(witImport),
                        },
                    ),
                ],
            });
            expect(imports.toSorted()).toEqual(expected);
            expect([...requirements].toSorted()).toEqual(expected);
        });
    });

    test.concurrent("routes the Buffer global through the audited Node builtin adapter", async () => {
        const root = await getTmpDir();
        const entry = join(root, "entry.js");
        const modules = await writeInjectionModules(root);
        await writeFile(entry, 'export const value = Buffer.from("value").toString();');

        const source = await bundleComponentSource(entry, {
            inject: nodeGlobals({ errorsModule: modules.errors }),
            plugins: [nodeBuiltinPlugin({ imports: [], exports: [] })],
        });

        assert.include(source, "deprecated Buffer() constructor");
        assert.include(source, "globalThis.Buffer = Buffer");
    });

    test.concurrent("omits the Buffer adapter when its global is unused or shadowed", async () => {
        const root = await getTmpDir();
        const modules = await writeInjectionModules(root);
        const unusedEntry = join(root, "unused.js");
        const shadowedEntry = join(root, "shadowed.js");
        await writeFile(unusedEntry, "export const value = 24;");
        await writeFile(shadowedEntry, "class Buffer {} export const value = new Buffer().constructor.name;");

        for (const entry of [unusedEntry, shadowedEntry]) {
            const source = await bundleComponentSource(entry, {
                inject: nodeGlobals({ bufferModule: modules.buffer, errorsModule: modules.errors }),
            });
            expect(source).not.toContain("__BUFFER_GLOBAL_MARKER__");
            expect(source).not.toContain(modules.buffer);
        }
    });

    test.concurrent("keeps an explicit bundle injection override", async () => {
        const root = await getTmpDir();
        const entry = join(root, "entry.js");
        const modules = await writeInjectionModules(root);
        const override = join(root, "override.js");
        await writeFile(entry, 'export const value = Buffer.from("value").toString();');
        await writeFile(
            override,
            "globalThis.__BUFFER_OVERRIDE_MARKER__ = true; export class Buffer { static from(value) { return { toString: () => value }; } }",
        );

        const source = await bundleComponentSource(entry, {
            inject: nodeGlobals({ bufferModule: modules.buffer, errorsModule: modules.errors }),
            config: { transform: { inject: { Buffer: [override, "Buffer"] } } },
        });

        assert.include(source, "__BUFFER_OVERRIDE_MARKER__");
        expect(source).not.toContain("__BUFFER_GLOBAL_MARKER__");
    });

    test("provides the supported Node globals to a StarlingMonkey guest", async () => {
        const { componentPath } = await componentizeFixture({
            fixture: "node-globals",
            entry: "source.js",
            wit: "source.wit",
            bundle: true,
            copy: true,
            extraArgs: ["--backend", "starlingmonkey"],
        });
        const { instance, cleanup } = await setupAsyncTest({
            component: {
                name: "node-globals",
                path: componentPath,
                imports: {
                    ...new WASIShim().getImportObject(),
                    "jco:node/console": consoleHost,
                },
            },
        });

        try {
            expect(JSON.parse(instance.run())).toEqual(EXPECTED_REPORT);
        } finally {
            await cleanup();
        }
    }, 600_000);
});
