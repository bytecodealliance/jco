import { join } from "node:path";
import { execArgv, versions } from "node:process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { preview1AdapterCommandPath } from "@bytecodealliance/jco";
import { componentNew } from "@bytecodealliance/jco-transpile/wasm-tools";

import { AsyncFunction } from "./common.js";
import { exec, jcoPath, getTmpDir, readComponentBytes, setupTestWithLocalShims } from "./helpers.js";

import { suite, test, assert } from "vitest";

const multiMemory = execArgv.includes("--experimental-wasm-multi-memory") ? ["--multi-memory"] : [];
const nodeMajorVersion = Number.parseInt(versions.node, 10);

suite("CLI", () => {
    test.concurrent("Resource transfer", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/stdio.composed.wasm`,
            ...multiMemory,
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        await writeFile(`${outDir}/package.json`, JSON.stringify({ type: "module" }));
        const m = await import(`${pathToFileURL(outDir)}/stdio.composed.js`);
        m.testStdio();

        await cleanup();
    });

    test.concurrent("Resource transfer valid lifting", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/stdio.composed.wasm`,
            ...multiMemory,
            "--valid-lifting-optimization",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        await writeFile(`${outDir}/package.json`, JSON.stringify({ type: "module" }));
        const m = await import(`${pathToFileURL(outDir)}/stdio.composed.js`);
        m.testStdio();

        await cleanup();
    });

    test.concurrent.skipIf(nodeMajorVersion <= 22)("Transpile with Wasm exnref support", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/stdio.composed.wasm`,
            ...multiMemory,
            "--bindgen-enable-wasm-exnref",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        await writeFile(`${outDir}/package.json`, JSON.stringify({ type: "module" }));
        const m = await import(`${pathToFileURL(outDir)}/stdio.composed.js`);
        m.testStdio();

        await cleanup();
    });

    test.concurrent("Transpile", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "flavorful";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            "--no-wasi-shim",
            "--name",
            name,
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/${name}.js`);
        assert.ok(source.toString().includes("export { test"));

        await cleanup();
    });

    test.concurrent("Transpile with Async Mode for JSPI", async () => {
        if (typeof WebAssembly.Suspending !== "function") {
            return;
        }

        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "async_call";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            `--name=${name}`,
            "--valid-lifting-optimization",
            "--tla-compat",
            "--instantiation=async",
            "--base64-cutoff=0",
            "--async-mode=jspi",
            "--async-imports=something:test/test-interface#call-async",
            "--async-exports=run-async",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        await writeFile(`${outDir}/package.json`, JSON.stringify({ type: "module" }));
        const m = await import(`${pathToFileURL(outDir)}/${name}.js`);
        const inst = await m.instantiate(undefined, {
            "something:test/test-interface": {
                callAsync: async () => "called async",
                callSync: () => "called sync",
            },
        });
        assert.strictEqual(inst.runSync instanceof AsyncFunction, false);
        assert.strictEqual(inst.runAsync instanceof AsyncFunction, true);

        assert.strictEqual(inst.runSync(), "called sync");
        assert.strictEqual(await inst.runAsync(), "called async");

        await cleanup();
    });

    test.concurrent("Transpile & Optimize & Minify", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "flavorful";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            "--name",
            name,
            "--valid-lifting-optimization",
            "--tla-compat",
            "--optimize",
            "--minify",
            "--base64-cutoff=0",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/${name}.js`);
        assert.ok(source.toString().includes("as test,"));

        await cleanup();
    });

    // TODO(unskip): Restore when jco-transpile emits the eager compilation hint.
    test.concurrent.skip("Transpile with eager compilation and minification", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();
        try {
            await exec(
                jcoPath,
                "transpile",
                "test/fixtures/components/flavorful.component.wasm",
                "--name",
                "flavorful",
                "--minify",
                "--eager-compile",
                "-o",
                outDir,
            );
            const source = await readFile(`${outDir}/flavorful.js`, "utf8");
            assert.ok(source.startsWith("//# allFunctionsCalledOnLoad\n"));
        } finally {
            await cleanup();
        }
    });

    test.concurrent("Transpile with tracing", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "flavorful";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            "--name",
            name,
            "--map",
            "testwasi=./wasi.js",
            "--tracing",
            "--base64-cutoff=0",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/${name}.js`, "utf8");
        assert.match(source, /\b(?:function|const) toResultString\b/);
        assert.ok(source.includes('console.error(`[iface="test:flavorful/test", function="f-list-in-record1"] call a'));
        assert.ok(
            source.includes(
                'console.error(`[iface="test:flavorful/test", function="list-of-variants"] return result=${toResultString(ret)}`);',
            ),
        );

        await cleanup();
    });

    test.concurrent("Type generation", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "types",
            "test/fixtures/wit/flavorful",
            "--world-name",
            "test:flavorful/flavorful",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/flavorful.d.ts`, "utf8");
        assert.ok(source.includes("export * as test from './interfaces/test-flavorful-test.js';")); // exported interface
        const iface = await readFile(`${outDir}/interfaces/test-flavorful-test.d.ts`, "utf8");
        assert.ok(!iface.includes("declare module 'test:flavorful/test' {")); // should *not* be an ambient module (guest types)
        assert.ok(iface.includes("export function listOfVariants(")); // function
        assert.ok(iface.includes("export type MyErrno =")); // enum
        assert.ok(iface.includes("export type ListInAlias =")); // type alias

        await cleanup();
    });

    test.concurrent("Type generation (specific features)", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "types",
            "test/fixtures/wit/feature-gates-unstable.wit",
            "--world-name",
            "test:feature-gates-unstable/gated",
            "--feature",
            "enable-c",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/interfaces/test-feature-gates-unstable-foo.d.ts`, "utf8");
        assert.ok(source.includes("export function a(): void;"));
        assert.ok(!source.includes("export function b(): void;"));
        assert.ok(source.includes("export function c(): void;"));

        await cleanup();
    });

    test.concurrent("Type generation (all features)", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "types",
            "test/fixtures/wit/feature-gates-unstable.wit",
            "--world-name",
            "test:feature-gates-unstable/gated",
            "--all-features",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/interfaces/test-feature-gates-unstable-foo.d.ts`, "utf8");
        assert.ok(source.includes("export function a(): void;"));
        assert.ok(source.includes("export function b(): void;"));
        assert.ok(source.includes("export function c(): void;"));

        await cleanup();
    });

    // NOTE: enabling all features and a specific feature means --all-features takes precedence
    test.concurrent("Type generation (all features + feature)", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "types",
            "test/fixtures/wit/feature-gates-unstable.wit",
            "--world-name",
            "test:feature-gates-unstable/gated",
            "--all-features",
            "--feature",
            "enable-c",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/interfaces/test-feature-gates-unstable-foo.d.ts`, "utf8");
        assert.ok(source.includes("export function a(): void;"));
        assert.ok(source.includes("export function b(): void;"));
        assert.ok(source.includes("export function c(): void;"));

        await cleanup();
    });

    test.concurrent("Type generation (declare imports)", async () => {
        const { outDir } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "guest-types",
            "test/fixtures/wit/flavorful",
            "--world-name",
            "test:flavorful/flavorful",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/interfaces/test-flavorful-test.d.ts`, "utf8");
        // NOTE: generation of guest types *no longer* produces an explicitly exported module
        // but rather contains an typescript ambient module (w/ opt-in for producing explicit
        // module declarations if necessary)
        //
        // see: https://github.com/bytecodealliance/jco/pull/528
        assert.ok(source.includes("declare module 'test:flavorful/test' {"));
    });

    test.concurrent("TypeScript naming checks", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/wit/ts-check/ts-check.wit`,
            "--stub",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        {
            const source = await readFile(`${outDir}/ts-check.d.ts`);
            assert.ok(source.toString().includes("function _class(): void"));
            assert.ok(source.toString().includes("export { _class as class }"));
        }
        {
            const source = await readFile(`${outDir}/interfaces/ts-naming-blah.d.ts`);
            assert.ok(source.toString().includes("function _class(): void"));
            assert.ok(source.toString().includes("export { _class as class }"));
        }

        await cleanup();
    });

    test.concurrent("Transpile to JS", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "flavorful";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            "--name",
            name,
            "--map",
            "test:flavorful/test=./flavorful.js",
            "--valid-lifting-optimization",
            "--tla-compat",
            // "--minify",
            // "false",
            "--js",
            "--base64-cutoff=0",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/${name}.js`, "utf8");
        assert.ok(source.includes("./flavorful.js"));
        assert.ok(source.includes("FUNCTION_TABLE"));
        assert.ok(source.includes("export {\n  $init"));

        await cleanup();
    });

    test.concurrent("Transpile without namespaced exports", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "flavorful";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            "--no-namespaced-exports",
            "--no-wasi-shim",
            "--name",
            name,
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/${name}.js`);
        const exportLine = source
            .toString()
            .split("\n")
            .find((line) => line.startsWith("export {"));
        assert.ok(exportLine);
        //Check that it does not contain the namespaced export
        assert.ok(!exportLine.includes("test:flavorful/test"));

        await cleanup();
    });

    test.concurrent("Transpile with namespaced exports", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "flavorful";
        const { stderr } = await exec(
            jcoPath,
            "transpile",
            `test/fixtures/components/${name}.component.wasm`,
            "--no-wasi-shim",
            "--name",
            name,
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/${name}.js`);
        const exportLine = source
            .toString()
            .split("\n")
            .find((line) => line.startsWith("export {"));
        assert.ok(exportLine);
        //Check that it does contain the namespaced export
        assert.match(exportLine, /test as (["'])test:flavorful\/test\1/);

        await cleanup();
    });

    test.concurrent("Optimize", async () => {
        const { outFile, cleanup } = await setupTestWithLocalShims();

        const wasmPath = fileURLToPath(new URL(`./fixtures/components/flavorful.component.wasm`, import.meta.url));
        const component = await readComponentBytes(wasmPath);
        const { stderr, stdout } = await exec(jcoPath, "opt", wasmPath, "-o", outFile);
        assert.strictEqual(stderr, "");
        assert.ok(stdout.includes("Core Module 1:"));
        const optimizedComponent = await readFile(outFile);
        assert.ok(optimizedComponent.byteLength < component.byteLength);

        await cleanup();
    });

    test.concurrent("Optimize nested component", async () => {
        const { outFile, cleanup } = await setupTestWithLocalShims();

        const component = await readFile(`test/fixtures/components/simple-nested.component.wasm`);
        const { stderr, stdout } = await exec(
            jcoPath,
            "opt",
            `test/fixtures/components/simple-nested.component.wasm`,
            "-o",
            outFile,
        );
        assert.strictEqual(stderr, "");
        assert.ok(stdout.includes("Core Module 1:"));
        const optimizedComponent = await readFile(outFile);
        assert.ok(optimizedComponent.byteLength < component.byteLength);

        await cleanup();
    });

    test.concurrent("Optimize component with Asyncify pass", async () => {
        const { outFile, cleanup } = await setupTestWithLocalShims();

        const component = await readFile(`test/fixtures/components/simple-nested-optimized.component.wasm`);
        const { stderr, stdout } = await exec(
            jcoPath,
            "opt",
            `test/fixtures/components/simple-nested-optimized.component.wasm`,
            "--asyncify",
            "-o",
            outFile,
        );
        assert.strictEqual(stderr, "");
        assert.ok(stdout.includes("Core Module 1:"));
        const asyncifiedComponent = await readFile(outFile);
        assert.ok(asyncifiedComponent.byteLength > component.byteLength); // should be larger

        await cleanup();
    });

    test.concurrent("Print & Parse", async () => {
        const { outFile, cleanup } = await setupTestWithLocalShims();

        const { stderr, stdout } = await exec(jcoPath, "print", `test/fixtures/components/flavorful.component.wasm`);
        assert.strictEqual(stderr, "");
        assert.strictEqual(stdout.slice(0, 10), "(component");
        {
            const { stderr, stdout } = await exec(
                jcoPath,
                "print",
                `test/fixtures/components/flavorful.component.wasm`,
                "-o",
                outFile,
            );
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout, "");
        }
        {
            const { stderr, stdout } = await exec(jcoPath, "parse", outFile, "-o", outFile);
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout, "");
            assert.ok(await readFile(outFile));
        }

        await cleanup();
    });

    test.concurrent("Wit shadowing stub test", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(jcoPath, "transpile", `test/fixtures/wit/app/app.wit`, "-o", outDir, "--stub");
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/app.js`, "utf8");
        assert.match(source, /\bclass PString\$1\s*\{/);

        await cleanup();
    });

    test.concurrent("Wit & New", async () => {
        const { outFile, cleanup } = await setupTestWithLocalShims();

        const { stderr, stdout } = await exec(jcoPath, "wit", `test/fixtures/components/flavorful.component.wasm`);
        assert.strictEqual(stderr, "");
        assert.ok(stdout.includes("world root {"));

        {
            const { stderr, stdout } = await exec(
                jcoPath,
                "embed",
                "--dummy",
                "--wit",
                "test/fixtures/wit/flavorful/flavorful.wit",
                "-m",
                "language=javascript",
                "-m",
                "processed-by=dummy-gen@test",
                "-o",
                outFile,
            );
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout, "");
        }

        {
            const { stderr, stdout } = await exec(jcoPath, "print", outFile);
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout.slice(0, 7), "(module");
        }
        {
            const { stderr, stdout } = await exec(jcoPath, "new", outFile, "-o", outFile);
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout, "");
        }
        {
            const { stderr, stdout } = await exec(jcoPath, "print", outFile);
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout.slice(0, 10), "(component");
        }
        {
            const { stdout, stderr } = await exec(jcoPath, "metadata-show", outFile, "--json");
            assert.strictEqual(stderr, "");
            const meta = JSON.parse(stdout);
            // wit-component folds the start shim into the fixup module.
            assert.deepStrictEqual(meta[0].metaType, {
                tag: "component",
                val: 4,
            });
            assert.deepStrictEqual(meta[1].producers, [
                [
                    "processed-by",
                    [
                        ["wit-component", "0.259.0"],
                        ["dummy-gen", "test"],
                    ],
                ],
                ["language", [["javascript", ""]]],
            ]);
        }

        await cleanup();
    });

    test.concurrent("Component new adapt", async () => {
        const { outFile, cleanup } = await setupTestWithLocalShims();
        const aliasOutFile = `${outFile}.alias.wasm`;

        const { stderr } = await exec(
            jcoPath,
            "new",
            "test/fixtures/modules/exitcode.wasm",
            "--wasi-reactor",
            "-o",
            outFile,
        );
        assert.strictEqual(stderr, "");

        {
            const { stderr, stdout } = await exec(jcoPath, "print", outFile);
            assert.strictEqual(stderr, "");
            assert.strictEqual(stdout.slice(0, 10), "(component");
        }

        {
            const { stderr: aliasStderr } = await exec(
                jcoPath,
                "tool",
                "core-to-component",
                "test/fixtures/modules/exitcode.wasm",
                "--wasi-reactor",
                "-o",
                aliasOutFile,
            );
            assert.strictEqual(aliasStderr, "");

            const output = await readFile(outFile);
            const aliasOutput = await readFile(aliasOutFile);
            assert.deepStrictEqual(aliasOutput, output);
            assert.deepStrictEqual([...output.subarray(0, 8)], [0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]);
        }

        await cleanup();
    });

    test.concurrent("Extract metadata", async () => {
        const { cleanup } = await setupTestWithLocalShims();

        const { stdout, stderr } = await exec(
            jcoPath,
            "metadata-show",
            "test/fixtures/modules/exitcode.wasm",
            "--json",
        );
        assert.strictEqual(stderr, "");
        assert.deepStrictEqual(JSON.parse(stdout), [
            {
                metaType: { tag: "module" },
                producers: [],
                range: [0, 262],
            },
        ]);

        await cleanup();
    });

    test.concurrent("Componentize", async () => {
        const { outDir, outFile, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "componentize",
            "test/fixtures/componentize/simple-resource/source.js",
            "-d",
            "all",
            "--aot",
            "-w",
            "test/fixtures/componentize/simple-resource/source.wit",
            "-o",
            outFile,
        );
        assert.strictEqual(stderr, "");
        {
            const { stderr } = await exec(jcoPath, "transpile", outFile, "--name", "componentize", "-o", outDir);
            assert.strictEqual(stderr, "");
        }
        await writeFile(`${outDir}/package.json`, JSON.stringify({ type: "module" }));
        const m = await import(`${pathToFileURL(outDir)}/componentize.js`);
        assert.strictEqual(m.hello(), "world");
        assert.strictEqual(m.foo.consumeBar(m.foo.createBar()), "bar1");

        await cleanup();
    });

    // https://github.com/bytecodealliance/jco/issues/106
    test.concurrent("transpile WASI mapping", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "transpile",
            // NOTE: any component that uses WASI will do
            "test/fixtures/components/resource_borrow_simple.component.wasm",
            "--name",
            "transpile-wasi-mapping",
            "--instantiation",
            "--map",
            "wasi:filesystem/types=custom-wasi:filesystem/types",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const outputJSPath = `${outDir}/transpile-wasi-mapping.js`;
        const source = await readFile(outputJSPath, "utf8");
        assert.match(source, /imports\[(["'])custom-wasi:filesystem\/types\1\]/);

        await cleanup();
    });

    // NOTE: this test works because hello-stdout.component.wasm
    // was built on a version of StarlingMonkey targeting WASI 0.2.3,
    // and this test ensures a mapping to *newer* WASI versions will not error.
    //
    // see: https://github.com/bytecodealliance/jco/pull/1252
    test.concurrent("mapping version matching", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const name = "hello_stdout";
        const componentPath = `test/fixtures/components/${name}.component.wasm`;
        let res = await exec(
            jcoPath,
            "transpile",
            componentPath,
            "--no-wasi-shim",
            // interface wildcard matched, although 0.2.0 < 0.2.3
            "--map",
            "wasi:cli/*@0.2.0=./cli.js",
            // interface wildcard sans version matches
            "--map",
            "wasi:io/*=./io.js",
            // exact interface matches
            "--map",
            "wasi:filesystem/types@0.2.3=./filesystem.js",
            "--name",
            name,
            "-o",
            outDir,
        );
        assert.strictEqual(res.stderr, "");
        let source = await readFile(`${outDir}/${name}.js`);
        source = source.toString();
        assert.match(source, /from (["'])\.\/cli\.js\1/);
        assert.match(source, /from (["'])\.\/io\.js\1/);
        assert.match(source, /from (["'])\.\/filesystem\.js\1/);

        // Since there aren't enough individual imports to map differently,
        // we perform the transpilation again with different settings below
        res = await exec(
            jcoPath,
            "transpile",
            componentPath,
            "--no-wasi-shim",
            // interface without version matches
            "--map",
            "wasi:cli/stdout=./cli.js",
            // exact match with older version
            "--map",
            "wasi:cli/environment@0.2.0=./cli-environment-older.js",
            // exact match with newer version
            "--map",
            "wasi:cli/stderr@0.2.10=./cli-stderr-newer.js",
            // no pre-release matching
            "--map",
            "wasi:cli/exit@0.2.3-rc.1=./cli-exit-prerelease.js",
            // interface wildcard with older version
            "--map",
            "wasi:io/*@0.2.0=./io.js",
            // incompat version (does *not* match)
            "--map",
            "wasi:filesystem/types@0.3.0=./filesystem-types.js",
            // higher version wins
            "--map",
            "wasi:filesystem/preopens@0.2.5=./filesystem-preopens-lower.js",
            "--map",
            "wasi:filesystem/preopens@0.2.10=./filesystem-preopens-higher.js",
            "--name",
            name,
            "-o",
            outDir,
        );
        assert.strictEqual(res.stderr, "");
        source = await readFile(`${outDir}/${name}.js`);
        source = source.toString();
        assert.match(source, /from (["'])\.\/cli\.js\1/);
        assert.match(source, /from (["'])\.\/cli-environment-older\.js\1/);
        assert.match(source, /from (["'])\.\/cli-stderr-newer\.js\1/);
        assert.notMatch(source, /from (["'])\.\/cli-exit-prerelease\.js\1/);
        assert.match(source, /from (["'])\.\/io\.js\1/);
        assert.notMatch(source, /from (["'])\.\/filesystem-types\.js\1/);
        assert.match(source, /from (["'])\.\/filesystem-preopens-higher\.js\1/);

        await cleanup();
    });

    // see: https://github.com/bytecodealliance/jco/issues/1664
    test.concurrent("picking worlds for typegen", async () => {
        const { outDir, cleanup } = await setupTestWithLocalShims();

        const { stderr } = await exec(
            jcoPath,
            "guest-types",
            "test/fixtures/wit/multiple-worlds/test.wit",
            "--world-name",
            "jco:test/world1",
            "-o",
            outDir,
        );
        assert.strictEqual(stderr, "");
        const source = await readFile(`${outDir}/interfaces/jco-test-foo1.d.ts`, "utf8");
        assert.include(source, "declare module 'jco:test/foo1' {");
        assert.notInclude(source, "declare module 'jco:test/foo2' {");

        await cleanup();
    });

    test.concurrent("hello_stdout", async () => {
        const outputDir = await getTmpDir();

        const component = await readComponentBytes(
            fileURLToPath(new URL("./fixtures/modules/hello_stdout.wasm", import.meta.url)),
        );
        const generatedComponent = await componentNew(component, [
            ["wasi_snapshot_preview1", await readComponentBytes(preview1AdapterCommandPath())],
        ]);

        const outputPath = join(outputDir, "hello_stdout.component.wasm");
        await writeFile(outputPath, generatedComponent);

        const { stdout, stderr } = await exec(jcoPath, "run", outputPath);
        assert.strictEqual(stdout, "writing to stdout: hello, world\n");
        assert.strictEqual(stderr, "writing to stderr: hello, world\n");
    });

    // https://github.com/bytecodealliance/jco/issues/550
    test.concurrent("pollable hang", async () => {
        await exec(
            jcoPath,
            "run",
            fileURLToPath(new URL("./fixtures/components/stdout-pollable-hang.component.wasm", import.meta.url)),
        );
    });
});

// Cache of componentize byte outputs
const CACHE_COMPONENTIZE_OUTPUT = {};

/**
 * Small cache for componentizations to save build time by storing componentize
 * output in memory
 *
 * @param {string} outputPath - path to where to write the component
 * @param {string[]} args - arguments to be fed to `jco componentize` (*without* "componentize" or "-o/--output")
 */
export async function cachedComponentize(outputPath, args) {
    const cacheKey = args.join("+");
    if (cacheKey in CACHE_COMPONENTIZE_OUTPUT) {
        await writeFile(outputPath, CACHE_COMPONENTIZE_OUTPUT[cacheKey]);
        return;
    }

    const { stderr } = await exec(jcoPath, "componentize", ...args, "-o", outputPath);
    assert.strictEqual(stderr, "");

    CACHE_COMPONENTIZE_OUTPUT[cacheKey] = await readFile(outputPath);
}
