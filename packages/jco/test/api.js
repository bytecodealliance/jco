import { fileURLToPath } from "node:url";
import { platform } from "node:process";
import { readFile } from "node:fs/promises";

import { suite, test, assert, beforeAll, expect } from "vitest";

import {
    transpile,
    types,
    opt,
    print,
    parse,
    componentNew,
    componentEmbed,
    metadataShow,
    preview1AdapterReactorPath,
} from "../src/api.js";

import { readComponentBytes } from "./helpers.js";

const isWindows = platform === "win32";

// - (2025/02/04) increased due to incoming implementations of async and new flush impl
// - (2025/08/07) increased due to async task implementations, refactors
// - (2025/12/16) increased due to more async task impl
// - (2026/03/09) increased due to more async task impl
// - (2026/05/15) increased due to addition of _FN_LOCALS
// - (2026/06/17) increased due to updated binaryen
// - (2026/07/06) increased due to updated jco-transpile (terser -> oxc-minify)
// - (2026/08/11) increased due to transpile fixes
// - (2026/09/08) jco-transpile 0.13 adds scheduler/cancellation, borrow tracking,
//   and trap handling: 181,694 -> 194,146 bytes with the same Binaryen and minifier.
// - (2026/11/13) jco-transpile 0.24 embeds the shared runtime; the fixture produces
//   204,561 bytes with the same Binaryen and minifier versions.
const FLAVORFUL_WASM_TRANSPILED_CODE_CHAR_LIMIT = 210_000;

suite("API", () => {
    let flavorfulWasmBytes;
    let exitCodeWasmBytes;

    beforeAll(async () => {
        const bytes = await Promise.all([
            readComponentBytes(`test/fixtures/components/flavorful.component.wasm`),
            readComponentBytes(`test/fixtures/modules/exitcode.wasm`),
        ]);
        flavorfulWasmBytes = bytes[0];
        exitCodeWasmBytes = bytes[1];
    });

    test.concurrent("Transpile", async () => {
        const name = "flavorful";
        const { files, imports, exports } = await transpile(flavorfulWasmBytes, {
            name,
        });
        assert.strictEqual(imports.length, 4);
        assert.strictEqual(exports.length, 3);
        assert.deepStrictEqual(exports[0], ["test", "instance"]);
        assert.ok(files[name + ".js"]);
    });

    test.concurrent("Transpile to JS", async () => {
        const name = "flavorful";
        const { files, imports, exports } = await transpile(flavorfulWasmBytes, {
            map: {
                "test:flavorful/*": "./*.js",
            },
            name,
            validLiftingOptimization: true,
            tlaCompat: true,
            base64Cutoff: 0,
            js: true,
        });
        assert.strictEqual(imports.length, 4);
        assert.strictEqual(exports.length, 3);
        assert.deepStrictEqual(exports[0], ["test", "instance"]);
        assert.deepStrictEqual(exports[1], ["test:flavorful/test", "instance"]);
        assert.deepStrictEqual(exports[2], ["testImports", "function"]);
        const source = Buffer.from(files[name + ".js"]).toString();
        assert.ok(source.includes("./test.js"));
        assert.ok(source.includes("FUNCTION_TABLE"));
        for (let i = 0; i < 2; i++) {
            assert.ok(source.includes(exports[i][0]));
        }
    });

    test.concurrent("Transpile map into package imports", async () => {
        const name = "flavorful";
        const { files, imports } = await transpile(flavorfulWasmBytes, {
            name,
            map: {
                "test:flavorful/*": "#*import",
            },
        });
        assert.strictEqual(imports.length, 4);
        assert.strictEqual(imports[0], "#testimport");
        const source = Buffer.from(files[name + ".js"]).toString();
        assert.match(source, /from (["'])#testimport\1/);
    });

    test.concurrent("Type generation", async () => {
        const files = await types("test/fixtures/wit/flavorful", {
            worldName: "test:flavorful/flavorful",
        });
        assert.strictEqual(Object.keys(files).length, 2);
        assert.strictEqual(Object.keys(files)[0], "flavorful.d.ts");
        assert.strictEqual(Object.keys(files)[1], "interfaces/test-flavorful-test.d.ts");
        assert.ok(
            Buffer.from(files[Object.keys(files)[0]]).includes(
                "export * as test from './interfaces/test-flavorful-test.js'",
            ),
        );
        assert.ok(Buffer.from(files[Object.keys(files)[1]]).includes("export type ListInAlias = "));
    });

    test.concurrent("Type generation (guest)", async () => {
        const files = await types("test/fixtures/wit/flavorful", {
            worldName: "test:flavorful/flavorful",
            guest: true,
        });
        assert.strictEqual(Object.keys(files).length, 2);
        assert.strictEqual(Object.keys(files)[1], "interfaces/test-flavorful-test.d.ts");
        assert.ok(Buffer.from(files[Object.keys(files)[0]]).includes("declare module 'test:flavorful/flavorful' {"));
        assert.ok(Buffer.from(files[Object.keys(files)[1]]).includes("declare module 'test:flavorful/test' {"));
    });

    test.concurrent("Print & Parse", async () => {
        const output = await print(flavorfulWasmBytes);
        assert.strictEqual(output.slice(0, 10), "(component");

        const componentParsed = await parse(output);
        assert.ok(componentParsed);
    });

    test.concurrent("Wit & New", async () => {
        const wit = await readFile(`test/fixtures/wit/flavorful/flavorful.wit`, "utf8");

        const generatedComponent = await componentEmbed({
            witSource: wit,
            dummy: true,
            metadata: [
                ["language", [["javascript", ""]]],
                ["processed-by", [["dummy-gen", "test"]]],
            ],
        });
        {
            const output = await print(generatedComponent);
            assert.strictEqual(output.slice(0, 7), "(module");
        }

        const newComponent = await componentNew(generatedComponent);
        {
            const output = await print(newComponent);
            assert.strictEqual(output.slice(0, 10), "(component");
        }

        const meta = await metadataShow(newComponent);
        // wit-component folds the start shim into the fixup module.
        assert.deepStrictEqual(meta[0].metaType, {
            tag: "component",
            val: 4,
        });
        expect(meta[1].producers).toStrictEqual([
            [
                "processed-by",
                [
                    ["wit-component", expect.stringMatching(/\S/)],
                    ["dummy-gen", "test"],
                ],
            ],
            ["language", [["javascript", ""]]],
        ]);
    });

    test.concurrent("Multi-file WIT", async () => {
        const witPath =
            (isWindows ? "//?/" : "") +
            fileURLToPath(new URL("./fixtures/componentize/simple-resource/source.wit", import.meta.url));

        const generatedComponent = await componentEmbed({
            dummy: true,
            witPath,
            metadata: [
                ["language", [["javascript", ""]]],
                ["processed-by", [["dummy-gen", "test"]]],
            ],
        });
        {
            const output = await print(generatedComponent);
            assert.strictEqual(output.slice(0, 7), "(module");
        }

        const newComponent = await componentNew(generatedComponent);
        {
            const output = await print(newComponent);
            assert.strictEqual(output.slice(0, 10), "(component");
        }

        const meta = await metadataShow(newComponent);
        // wit-component folds the start shim into the fixup module.
        assert.deepStrictEqual(meta[0].metaType, {
            tag: "component",
            val: 4,
        });
        expect(meta[1].producers).toStrictEqual([
            [
                "processed-by",
                [
                    ["wit-component", expect.stringMatching(/\S/)],
                    ["dummy-gen", "test"],
                ],
            ],
            ["language", [["javascript", ""]]],
        ]);
    });

    test.concurrent("Component new adapt", async () => {
        const generatedComponent = await componentNew(exitCodeWasmBytes, [
            ["wasi_snapshot_preview1", await readComponentBytes(preview1AdapterReactorPath())],
        ]);

        await print(generatedComponent);
    });

    // A module may import an older 0.2.x interface with functions the adapter's newer
    // release lacks; the adapter's world must not replace it (see
    // `cargo xtask update-preview1-adapters`).
    test.concurrent("Component new adapt keeps older WASI imports", async () => {
        const module = await componentEmbed({
            witSource: `
                package test:adapter-world;
                world module {
                    import wasi:sockets/network@0.2.10;
                }
                package wasi:sockets@0.2.10 {
                    interface network {
                        only-in-0-2-10: func();
                    }
                }`,
            dummy: true,
        });
        await componentNew(module, [
            ["wasi_snapshot_preview1", await readComponentBytes(preview1AdapterReactorPath())],
        ]);
    });

    test.concurrent("Extract metadata", async () => {
        const meta = await metadataShow(exitCodeWasmBytes);
        assert.deepStrictEqual(meta, [
            {
                metaType: { tag: "module" },
                producers: [],
                name: undefined,
                parentIndex: undefined,
                range: [0, 262],
            },
        ]);
    });

    test.concurrent("Optimize", async () => {
        const { component: optimizedComponent } = await opt(flavorfulWasmBytes);
        assert.ok(optimizedComponent.byteLength < flavorfulWasmBytes.byteLength);
    });

    test.concurrent("Transpile & Optimize & Minify", async () => {
        const name = "flavorful";
        const { files, imports, exports } = await transpile(flavorfulWasmBytes, {
            name,
            minify: true,
            validLiftingOptimization: true,
            tlaCompat: true,
            optimize: true,
            base64Cutoff: 0,
        });
        assert.strictEqual(imports.length, 4);
        assert.strictEqual(exports.length, 3);
        assert.deepStrictEqual(exports[0], ["test", "instance"]);
        expect(files[name + ".js"].length).lessThan(FLAVORFUL_WASM_TRANSPILED_CODE_CHAR_LIMIT);
    });
});
