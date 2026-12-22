import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, test } from "vitest";
import { worldMetadataFor } from "../../src/cmd/componentize.js";

import {
    CHILD_PROCESS_WIT_REQUIREMENT,
    CRYPTO_KDF_WIT_REQUIREMENT,
    TIMERS_WIT_REQUIREMENT,
    injectNodeWitImports,
    witInjectionWarnings,
} from "../../src/node-wit.js";
import { exec, getTmpDir, jcoPath, transpileComponent } from "../helpers.js";

async function fixture(files) {
    const root = await getTmpDir();
    for (const [name, source] of Object.entries(files)) {
        const path = join(root, name);
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, source);
    }
    return root;
}

const requirement = CHILD_PROCESS_WIT_REQUIREMENT;

describe("Node API WIT import injection", () => {
    test("keeps a selected WIT file isolated from sibling worlds after injecting dependencies", async () => {
        const root = await fixture({
            "source.js": 'import console from "node:console"; export function run() { return typeof console.log; }\n',
            "selected.wit": "package test:selected; world component { export run: func() -> string; }\n",
            "alternative.wit": "package test:selected; world component { export run: func() -> u32; }\n",
        });
        const componentPath = join(root, "component.wasm");
        for (let attempt = 0; attempt < 2; attempt++) {
            await exec(
                jcoPath,
                "componentize",
                join(root, "source.js"),
                "--bundle",
                "-w",
                join(root, "selected.wit"),
                "-n",
                "component",
                "-o",
                componentPath,
                { closeStdin: true },
            );
        }
        expect(await readFile(join(root, "selected.wit"), "utf8")).toContain("import jco:node/console@0.1.0;");
        expect(await readFile(join(root, "alternative.wit"), "utf8")).not.toContain("jco:node");
        const { modulePath } = await transpileComponent({ componentPath, name: "selected" });
        const component = await import(modulePath);
        expect(component.run()).toBe("function");
    }, 180_000);

    test.concurrent.each([
        ["crypto-kdf", CRYPTO_KDF_WIT_REQUIREMENT],
        ["timers", TIMERS_WIT_REQUIREMENT],
    ])("installs a %s dependency that parses on its own", async (name, requirement) => {
        const root = await fixture({
            "app.wit": "package example:app;\n\nworld app {\n  export run: func();\n}\n",
        });

        await injectNodeWitImports(root, undefined, [requirement]);
        const { imports } = await worldMetadataFor(root);
        expect(imports).toContainEqual(expect.objectContaining({ namespace: "jco", package: "node", interface: name }));
    });

    test.concurrent("adds a generated import and dependency to a single-world WIT directory", async () => {
        const root = await fixture({
            "app.wit": "package example:app;\n\nworld app {\n  export run: func();\n}\n",
        });

        const result = await injectNodeWitImports(root, undefined, [requirement]);
        const source = await readFile(join(root, "app.wit"), "utf8");
        expect(result).toEqual({
            witPath: root,
            worldFile: join(root, "app.wit"),
            dependencyFiles: [
                join(root, "deps/jco-node-0.1.0/types.wit"),
                join(root, "deps/jco-node-0.1.0/child-process.wit"),
            ],
            imports: ["jco:node/child-process@0.1.0"],
            exports: [],
        });
        expect(source).toContain("// Added by Jco because bundled source imports node:child_process.");
        expect(source).toContain("import jco:node/child-process@0.1.0;");
        await expect(stat(join(root, "deps/jco-node-0.1.0/child-process.wit"))).resolves.toBeDefined();
        await expect(stat(join(root, "deps/jco-node-0.1.0/types.wit"))).resolves.toBeDefined();
        const metadata = await worldMetadataFor(root, "app");
        expect(metadata.imports).toContainEqual(
            expect.objectContaining({ namespace: "jco", package: "node", interface: "child-process" }),
        );
        expect(witInjectionWarnings(result)).toEqual([
            expect.stringContaining(`to ${join(root, "app.wit")}`),
            // Shared types are installed alongside the interface that uses them.
            expect.stringContaining(join(root, "deps/jco-node-0.1.0/types.wit")),
            expect.stringContaining(join(root, "deps/jco-node-0.1.0/child-process.wit")),
        ]);
    });

    test.concurrent("is a no-op when run a second time", async () => {
        const root = await fixture({ "app.wit": "package example:app;\nworld app {}\n" });
        await injectNodeWitImports(root, undefined, [requirement]);
        const once = await readFile(join(root, "app.wit"), "utf8");

        expect(await injectNodeWitImports(root, undefined, [requirement])).toBeUndefined();
        expect(await readFile(join(root, "app.wit"), "utf8")).toBe(once);
        expect(once.match(/import jco:node\/child-process@0\.1\.0;/g)).toHaveLength(1);
    });

    test.concurrent("does not alter a user-provided import or add a duplicate dependency", async () => {
        const source = "package example:app;\nworld app {\n  import jco:node/child-process@0.1.0;\n}\n";
        const root = await fixture({
            "app.wit": source,
            "deps/jco-node-0.1.0/child-process.wit": "package jco:node@0.1.0; // user managed\n",
        });

        expect(await injectNodeWitImports(root, undefined, [requirement])).toBeUndefined();
        expect(await readFile(join(root, "app.wit"), "utf8")).toBe(source);
        expect(await readFile(join(root, "deps/jco-node-0.1.0/child-process.wit"), "utf8")).toContain("user managed");
    });

    test.concurrent("recognizes an aliased user-provided import", async () => {
        const source = "package example:app;\nworld app {\n  import subprocess: jco:node/child-process@0.1.0;\n}\n";
        const root = await fixture({ "app.wit": source });
        expect(await injectNodeWitImports(root, undefined, [requirement])).toBeUndefined();
        expect(await readFile(join(root, "app.wit"), "utf8")).toBe(source);
    });

    test.concurrent("deduplicates repeated detector reports", async () => {
        const root = await fixture({ "app.wit": "package example:app;\nworld app {}\n" });
        await injectNodeWitImports(root, undefined, [requirement, requirement]);
        const source = await readFile(join(root, "app.wit"), "utf8");
        expect(source.match(/import jco:node\/child-process@0\.1\.0;/g)).toHaveLength(1);
    });

    test.concurrent("injects only into an explicitly selected world", async () => {
        const root = await fixture({
            "worlds.wit": [
                "package example:app@1.0.0;",
                "world first { export first: func(); }",
                "world second { export second: func(); }",
                "",
            ].join("\n"),
        });

        await injectNodeWitImports(root, "example:app/second@1.0.0", [requirement]);
        const source = await readFile(join(root, "worlds.wit"), "utf8");
        expect(source.indexOf("import jco:node/child-process@0.1.0;")).toBeGreaterThan(source.indexOf("world second"));
        expect(source.indexOf("import jco:node/child-process@0.1.0;")).toBeLessThan(source.lastIndexOf("}"));
        expect(source.slice(source.indexOf("world first"), source.indexOf("world second"))).not.toContain(
            "child-process",
        );
    });

    test.concurrent("requires an explicit selection when multiple worlds exist", async () => {
        const source = "package example:app;\nworld first {}\nworld second {}\n";
        const root = await fixture({ "worlds.wit": source });
        await expect(injectNodeWitImports(root, undefined, [requirement])).rejects.toThrow(/specify --world/);
        expect(await readFile(join(root, "worlds.wit"), "utf8")).toBe(source);
    });

    test.concurrent("reports a selected world that cannot be found", async () => {
        const root = await fixture({ "app.wit": "package example:app;\nworld app {}\n" });
        await expect(injectNodeWitImports(root, "missing", [requirement])).rejects.toThrow(
            /selected world missing was not found/,
        );
    });

    test.concurrent("ignores world and import text inside comments", async () => {
        const root = await fixture({
            "app.wit": [
                "package example:app;",
                "// world fake { import jco:node/child-process@0.1.0; }",
                "/* world also-fake {} */",
                "world app {}",
                "",
            ].join("\n"),
        });
        await injectNodeWitImports(root, undefined, [requirement]);
        const source = await readFile(join(root, "app.wit"), "utf8");
        expect(source.match(/^[ ]*import jco:node\/child-process@0\.1\.0;/gm)).toHaveLength(1);
    });

    test.concurrent("supports a WIT file path and preserves CRLF newlines", async () => {
        const root = await fixture({ "app.wit": "package example:app;\r\nworld app {\r\n}\r\n" });
        const witFile = join(root, "app.wit");
        const result = await injectNodeWitImports(witFile, "app", [requirement]);
        const source = await readFile(witFile, "utf8");
        expect(source).toContain("node:child_process.\r\n  import");
        expect(source.replaceAll("\r\n", "")).not.toContain("\n");
        await expect(stat(join(root, "deps/jco-node-0.1.0/child-process.wit"))).resolves.toBeDefined();
        await expect(stat(join(root, "deps/jco-node-0.1.0/types.wit"))).resolves.toBeDefined();
        const metadata = await worldMetadataFor(result.witPath, "app");
        expect(metadata.imports).toContainEqual(expect.objectContaining({ interface: "child-process" }));
    });

    test.concurrent("does not inspect or modify a missing WIT path when nothing was detected", async () => {
        expect(await injectNodeWitImports("/does/not/exist", undefined, [])).toBeUndefined();
    });

    test.concurrent("does not overwrite an existing dependency when adding a missing import", async () => {
        const root = await fixture({
            "app.wit": "package example:app;\nworld app {}\n",
            "deps/jco-node-0.1.0/child-process.wit": "package jco:node@0.1.0; // pinned by user\n",
            "deps/jco-node-0.1.0/types.wit": "package jco:node@0.1.0; // pinned by user\n",
        });
        const result = await injectNodeWitImports(root, undefined, [requirement]);
        expect(result.dependencyFiles).toEqual([]);
        expect(await readFile(join(root, "deps/jco-node-0.1.0/child-process.wit"), "utf8")).toContain("pinned by user");
    });

    test.concurrent("leaves the world unchanged when a generated dependency cannot be read", async () => {
        const source = "package example:app;\nworld app {}\n";
        const root = await fixture({ "app.wit": source });
        await expect(
            injectNodeWitImports(root, undefined, [
                { ...requirement, dependencyDirectory: "missing", dependencySources: [join(root, "missing.wit")] },
            ]),
        ).rejects.toThrow();
        expect(await readFile(join(root, "app.wit"), "utf8")).toBe(source);
    });

    test.concurrent("rejects an unterminated selected world without modifying it", async () => {
        const source = "package example:app;\nworld app {\n";
        const root = await fixture({ "app.wit": source });
        await expect(injectNodeWitImports(root, "app", [requirement])).rejects.toThrow(
            /unterminated WIT world declaration/,
        );
        expect(await readFile(join(root, "app.wit"), "utf8")).toBe(source);
    });
});
