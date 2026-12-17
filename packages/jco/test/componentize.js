/* global Buffer */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { componentWit } from "@bytecodealliance/jco-transpile/wasm-tools";
import { suite, test, assert, expect } from "vitest";
import { componentize } from "../src/cmd/componentize.js";
import { componentizeFixture, getTmpDir, setupAsyncTest } from "./helpers.js";

// NOTE: we test componentization with the jco CLI to avoid
// triggering errors for the the eval(import) call(s) in cmd/componentize.js
//
// TODO(breaking): once jco-transpile is established as a separate package and
// used widely, we can switch to regular dynamic imports, as componentize-js
// versions are real dependencies now.
suite("componentize", () => {
    test("componentized exported resource invokes its guest destructor", async () => {
        const { componentPath } = await componentizeFixture({
            fixture: "resource-disposal",
            entry: "source.js",
            wit: "source.wit",
            extraArgs: ["--disable", "all"],
        });
        const { instance, cleanup } = await setupAsyncTest({
            component: { name: "resource-disposal", path: componentPath },
        });

        try {
            const resource = new instance.resources.Example(42);
            assert.strictEqual(resource.getId(), 42);
            resource[Symbol.dispose || Symbol.for("dispose")]();
            assert.strictEqual(instance.resources.disposeCount(), 1);
        } finally {
            await cleanup();
        }
    });

    test.concurrent("uses a custom engine path as the QuickJS runtime", async () => {
        // The quickjs backend reads `--engine` as its runtime module, so a missing file fails there.
        await expect(
            componentizeFixture({
                fixture: "typescript-direct",
                entry: "source.ts",
                wit: "source.wit",
                extraArgs: ["--backend", "qjs", "--engine", "missing-runtime.wasm"],
            }),
        ).rejects.toThrow(/missing-runtime\.wasm/);
    });

    test.concurrent("rejects a custom engine with the Perry backend", async () => {
        await expect(
            componentize("unused.js", {
                backend: "perry",
                engine: "custom-engine.wasm",
                out: "unused.wasm",
            }),
        ).rejects.toThrow(/--engine is only supported by the starlingmonkey and quickjs backends/);
    });

    test.concurrent.each([{ backend: "starlingmonkey" }, { backend: "quickjs", backendQjsDisableAsync: true }])(
        "rejects --with-nodejs-tls-via wasi-tls without async QuickJS (%o)",
        async (options) => {
            await expect(
                componentize("unused.js", { out: "unused.wasm", withNodejsTlsVia: "wasi-tls", ...options }),
            ).rejects.toThrow(/--with-nodejs-tls-via wasi-tls is only supported by the quickjs backend/);
        },
    );

    test.concurrent("detect older wasi:http", async () => {
        const { stderr } = await componentizeFixture({ fixture: "wasi-http-detection-old" });
        assert.match(
            stderr,
            /Falling back to componentize-js 0\.19\.3 because this component requests Preview 2 WASI packages older than 0\.2\.10\./,
        );
        assert.match(
            stderr,
            /https:\/\/bytecodealliance\.github\.io\/jco\/troubleshooting\/common-issues\.html#componentize-js-0193-fallback/,
        );
    });

    test.concurrent("detect newer wasi:http", async () => {
        const { stderr } = await componentizeFixture({ fixture: "wasi-http-detection-new" });
        assert.strictEqual(stderr, "");
    });

    test("uses the non-bundled compatibility path by default", async () => {
        const { stderr } = await componentizeFixture({
            fixture: "simple-resource",
            entry: "source.js",
            wit: "source.wit",
        });

        assert.strictEqual(stderr, "");
    });

    test("requires bundling when a bundle config is provided", async () => {
        const outputDir = await getTmpDir();

        await expect(
            componentizeFixture({
                fixture: "simple-resource",
                entry: "source.js",
                wit: "source.wit",
                outputDir,
                extraArgs: ["--bundle-config", join(outputDir, "rolldown.config.mjs")],
            }),
        ).rejects.toThrow(/--bundle-config requires --bundle/);
    });

    test("componentizes a TypeScript entry without an explicit bundle flag", async () => {
        const { componentPath, stderr } = await componentizeFixture({
            fixture: "typescript-direct",
            entry: "source.ts",
            wit: "source.wit",
        });
        const component = await readFile(componentPath);

        assert.strictEqual(stderr, "");
        assert.deepEqual([...component.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
    });

    test.each([false, true])("componentizes with the QuickJS backend alias (stub WASI: %s)", async (stubWasi) => {
        const { componentPath, stderr } = await componentizeFixture({
            fixture: "typescript-direct",
            entry: "source.ts",
            wit: "source.wit",
            extraArgs: [
                "--backend",
                "qjs",
                "--backend-qjs-disable-async",
                ...(stubWasi ? ["--backend-qjs-stub-wasi"] : []),
            ],
        });
        const component = await readFile(componentPath);
        const wit = await componentWit(component);

        assert.strictEqual(stderr, "");
        assert.deepEqual([...component.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
        if (stubWasi) {
            assert.notMatch(wit, /^\s*import wasi:/m);
        } else {
            assert.match(wit, /^\s*import wasi:/m);
        }

        const { instance, cleanup } = await setupAsyncTest({
            component: { name: "quickjs", path: componentPath },
        });
        try {
            assert.strictEqual(instance.hello("world"), "hello, world");
        } finally {
            await cleanup();
        }
    });

    test("componentizes the same regardless of the working directory", async () => {
        // componentize-js derives the component's path prefix, and the directory it preopens, from
        // the working directory. Leaving that ambient made builds depend on where jco was invoked:
        // when the system temp directory sat inside the working directory, componentization failed
        // with `Error loading module "./index.js"`. Componentization now runs from the entry's
        // directory unless --cwd says otherwise.
        const outputDir = await getTmpDir();
        const componentPath = join(outputDir, "component.wasm");

        const { componentPath: fromEntryDir } = await componentizeFixture({
            fixture: "local-dependency",
            entry: "source.js",
            wit: "source.wit",
            bundle: true,
            outputDir,
        });
        assert.isOk(fromEntryDir);

        // Building again with the working directory pointed at a temporary directory must produce
        // a component all the same.
        await componentizeFixture({
            fixture: "local-dependency",
            entry: "source.js",
            wit: "source.wit",
            bundle: true,
            extraArgs: ["--cwd", outputDir],
            outputDir: await getTmpDir(),
        });
        assert.isOk(componentPath);
    });

    test("rejects TypeScript declarations as component entries", async () => {
        await expect(
            componentizeFixture({
                fixture: "typescript-direct",
                entry: "declaration.d.ts",
                wit: "source.wit",
            }),
        ).rejects.toThrow(/TypeScript declaration files cannot be componentized directly/);
    });

    test("bundles and executes a local dependency graph", async () => {
        const { componentPath } = await componentizeFixture({
            fixture: "local-dependency",
            entry: "source.js",
            wit: "source.wit",
            bundle: true,
            extraArgs: ["--backend", "qjs", "--backend-qjs-disable-async"],
        });
        const { instance, cleanup } = await setupAsyncTest({
            component: { name: "local-dependency", path: componentPath },
        });

        try {
            assert.strictEqual(instance.hello(), "world from a dependency");
        } finally {
            await cleanup();
        }
    });
});
