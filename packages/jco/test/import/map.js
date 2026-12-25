import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { componentWit } from "@bytecodealliance/jco-transpile/wasm-tools";
import { describe, expect, test } from "vitest";

import { bundleComponentChunk } from "../../src/bundle.js";
import { createImportMap, importMapPlugin } from "../../src/import/map.js";
import { exec, getTmpDir, jcoPath, transpileComponent } from "../helpers.js";

/** Node 22 lacks the modern JSPI API that components with async QuickJS exports run on. */
const hasJspi = typeof WebAssembly.Suspending === "function";

/** Write files, keyed by relative path, to a new temporary directory. */
async function fixture(files) {
    const root = await getTmpDir();
    for (const [name, source] of Object.entries(files)) {
        const path = join(root, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, source);
    }
    return root;
}

/** Bundle `entry.js` of a fixture with import mappings. */
function bundle(root, mappings) {
    const entry = join(root, "entry.js");
    const importMap = createImportMap(mappings);
    return bundleComponentChunk(entry, {
        internal: (specifier) => importMap(specifier) !== undefined,
        plugins: [importMapPlugin(importMap, entry)],
    });
}

describe.concurrent("import map lookup", () => {
    test.each([
        ["exact", { "a:b/c@0.2.1": "exact", "a:b/c": "unversioned" }, "a:b/c@0.2.1", "exact"],
        ["exact without version", { "a:b/c": "unversioned", "a:b/*@0.2.1": "wild" }, "a:b/c@0.2.1", "unversioned"],
        ["versioned wildcard", { "a:b/*": "any/*", "a:b/*@0.2.1": "wild/*" }, "a:b/c@0.2.1", "wild/c"],
        ["highest compatible", { "a:b/c@0.2.9": "9", "a:b/c@0.2.10": "10", "a:b/c@0.3.0": "3" }, "a:b/c@0.2.1", "10"],
        ["compatible wildcard", { "a:b/*": "any", "a:b/*@0.3.0": "wild/*" }, "a:b/c@0.3.1", "wild/c"],
        ["unversioned wildcard", { "a:b/*": "any/*" }, "a:b/c@0.2.1", "any/c"],
        ["bare name", { log: "logger" }, "log", "logger"],
    ])("matches %s", (_name, mappings, specifier, module) => {
        expect(createImportMap(mappings)(specifier)).toEqual({ module });
    });

    test.each([
        ["an incompatible version", { "a:b/c@0.2.0": "x" }, "a:b/c@0.3.0"],
        ["another prerelease", { "a:b/c@0.3.0-draft": "x" }, "a:b/c@0.3.0"],
        ["overlapping wildcard ends", { "a:b/cc*c@1.0.0": "x" }, "a:b/cc@1.0.0"],
        ["a source file", { "*": "x" }, "./local.js"],
    ])("does not match %s", (_name, mappings, specifier) => {
        expect(createImportMap(mappings)(specifier)).toBeUndefined();
    });

    test("parses command line mappings", () => {
        const importMap = createImportMap(["a:b/*=./providers/*.js#*", "c:d/e=#internal"]);
        expect(importMap("a:b/c@1.0.0")).toEqual({ module: resolve("providers/c.js"), member: "c" });
        expect(importMap("c:d/e")).toEqual({ module: "#internal" });
        expect(() => createImportMap(["a:b/c"])).toThrow(/expected <specifier>=<module>/);
    });
});

describe.concurrent("import map bundling", () => {
    test("bundles modules, packages and interface members", async () => {
        const root = await fixture({
            "entry.js": `
                import { one } from "a:b/module@1.0.0";
                import { two } from "a:b/package@1.0.0";
                import * as wallClock from "a:b/wall-clock@1.0.0";
                import { kept } from "wasi:keep/it@0.2.0";
                export const run = () => [one(), two(), wallClock.three(), kept()];`,
            "module.js": "export const one = () => 'from-module';",
            "clocks.js": "export const wallClock = { three: () => 'from-member' };",
            "node_modules/provider/package.json": '{"name":"provider","type":"module","exports":"./index.js"}',
            "node_modules/provider/index.js": "export const two = () => 'from-package';",
        });
        const { code, imports } = await bundle(root, {
            "a:b/module": join(root, "module.js"),
            "a:b/package": "provider",
            "a:b/wall-clock": `${join(root, "clocks.js")}#wall-clock`,
        });
        expect(imports).toEqual(["wasi:keep/it@0.2.0"]);
        const runnable = join(root, "bundle.mjs");
        await writeFile(join(root, "kept.mjs"), "export const kept = () => 'from-host';");
        await writeFile(runnable, code.replace("wasi:keep/it@0.2.0", "./kept.mjs"));
        const { run } = await import(runnable);
        expect(run()).toEqual(["from-module", "from-package", "from-member", "from-host"]);
    });

    test("lets a module wrap the import it is mapped to", async () => {
        const root = await fixture({
            "entry.js": 'import { get } from "a:b/c@1.0.0"; export const run = () => get();',
            "wrap.js": 'import { get as inner } from "a:b/c@1.0.0"; export const get = () => `wrapped ${inner()}`;',
        });
        const { code, imports } = await bundle(root, { "a:b/c@1.0.0": join(root, "wrap.js") });
        expect(imports).toEqual(["a:b/c@1.0.0"]);
        expect(code).toContain("wrapped");
    });

    test("ignores a missing module that only unused code imports", async () => {
        const root = await fixture({
            "entry.js": 'import { get } from "a:b/c@1.0.0"; const unused = () => get(); export const run = () => 1;',
        });
        const { imports } = await bundle(root, { "a:b/*": join(root, "*.js") });
        expect(imports).toEqual([]);
    });

    test("names the mapping whose module is missing", async () => {
        const root = await fixture({ "entry.js": 'export { get } from "a:b/c@1.0.0";' });
        await expect(bundle(root, { "a:b/c": join(root, "missing.js") })).rejects.toThrow(
            /missing\.js.*a:b\/c@1\.0\.0/,
        );
    });
});

describe.concurrent("jco componentize --map", () => {
    const wit = `package example:app;
interface greeter { greet: func(name: string) -> string; }
world app {
  import greeter;
  export run: func() -> string;
}
`;

    test.each(["starlingmonkey", "quickjs"])(
        "supplies custom and Node imports from guest modules in %s",
        async (backend) => {
            const root = await fixture({
                "app.js": `
                    import { greet } from "example:app/greeter";
                    import console from "node:console";
                    import { written } from "./providers/console.js";
                    export function run() {
                        console.log(greet("guest"));
                        return written.join("");
                    }`,
                "greeter.js": "export const greet = (name) => `hello ${name}`;",
                "providers/console.js": `
                    export const written = [];
                    export const write = (destination, value) => void written.push(destination, ":", value);
                    export const isTerminal = () => false;
                    export const colorDepth = () => 1;`,
                "wit/app.wit": wit,
            });
            const componentPath = join(root, "app.wasm");
            const { stderr } = await exec(
                jcoPath,
                "componentize",
                join(root, "app.js"),
                "--bundle",
                "--backend",
                backend,
                ...(backend === "quickjs" && !hasJspi ? ["--backend-qjs-disable-async"] : []),
                "--wit",
                join(root, "wit"),
                "--map",
                `example:app/greeter=${join(root, "greeter.js")}`,
                "--map",
                `jco:node/*@0.1.0=${join(root, "providers")}/*.js`,
                "-o",
                componentPath,
                { closeStdin: true },
            );
            expect(stderr).toBe("");
            expect(await readFile(join(root, "wit/app.wit"), "utf8")).toBe(wit);

            const componentWorld = await componentWit(await readFile(componentPath));
            expect(componentWorld).not.toMatch(/import (?:jco:node|example:app)/);
            const { modulePath } = await transpileComponent({ componentPath, name: "app" });
            const { run } = await import(modulePath);
            expect(run()).toBe("stdout:hello guest\n");
        },
        600_000,
    );

    test("drops the callback export of a mapped Node capability", async () => {
        const root = await fixture({
            "app.js": `
                let fired = 0;
                export function run() {
                    setTimeout(() => fired++, 5);
                    return String(fired);
                }`,
            "timers.js": `
                import { timersCallbacks } from "jco:node-timer-callbacks";
                export function schedule(_delay, _repeat, callback) {
                    timersCallbacks.dispatch(callback);
                    return 1;
                }
                export function cancel() {}
                export function setRef() {}`,
            "wit/app.wit": `package example:app;
world app {
  import jco:node/timers@0.1.0;
  export jco:node/timers-callbacks@0.1.0;
  export run: func() -> string;
}
`,
            "wit/deps/jco-node-0.1.0/timers.wit": await readFile(
                new URL("../../lib/wit/builtin/jco-node-0.1.0/timers.wit", import.meta.url),
                "utf8",
            ),
        });
        const componentPath = join(root, "app.wasm");
        await exec(
            jcoPath,
            "componentize",
            join(root, "app.js"),
            "--bundle",
            "--backend",
            "quickjs",
            "--wit",
            join(root, "wit"),
            "--map",
            `jco:node/timers@0.1.0=${join(root, "timers.js")}`,
            "-o",
            componentPath,
            { closeStdin: true },
        );
        expect(await componentWit(await readFile(componentPath))).not.toContain("jco:node/timers");

        // Task timers need the async QuickJS ABI, which only runs on hosts with JSPI.
        if (hasJspi) {
            const { modulePath } = await transpileComponent({ componentPath, name: "app" });
            const { run } = await import(modulePath);
            expect(await run()).toBe("1");
        }
    }, 600_000);

    test("requires bundling", async () => {
        const root = await fixture({ "app.js": "export const run = () => '';", "app.wit": wit });
        await expect(
            exec(
                jcoPath,
                "componentize",
                join(root, "app.js"),
                "--wit",
                join(root, "app.wit"),
                "--map",
                "a:b/c=./c.js",
                "-o",
                join(root, "app.wasm"),
            ),
        ).rejects.toThrow(/--map requires --bundle/);
    });
});
