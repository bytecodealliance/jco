import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { componentWit } from "@bytecodealliance/jco-transpile/wasm-tools";
import { WASIShim } from "@bytecodealliance/preview2-shim/instantiation";
import { assert, expect, suite, test } from "vitest";

import {
    FS_WIT_REQUIREMENT,
    PATH_WIT_REQUIREMENT,
    VFS_WASI_FILESYSTEM_WIT_REQUIREMENTS,
    injectNodeWitImports,
} from "../../src/node-wit.js";
import { COMPONENT_JS_FIXTURES_DIR } from "../common.js";
import { componentizeFixture, exec, getTmpDir, jcoPath, setupAsyncTest, transpileComponent } from "../helpers.js";

/** jco-std's Node host adapter, which an application must opt into explicitly. */
const NODE_HOST = import.meta.resolve("@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/fs/host/node");

suite("node:fs in a component", () => {
    test.concurrent("injects one filesystem capability into the selected world", async () => {
        const root = await getTmpDir();
        const wit = join(root, "worlds.wit");
        await writeFile(
            wit,
            ["package example:filesystem;", "world unused {}", "world app { export run: func(); }", ""].join("\n"),
        );

        try {
            await injectNodeWitImports(root, "example:filesystem/app", [FS_WIT_REQUIREMENT, FS_WIT_REQUIREMENT]);
            expect(await injectNodeWitImports(root, "app", [FS_WIT_REQUIREMENT])).toBeUndefined();

            const source = await readFile(wit, "utf8");
            expect(source.match(/import jco:node\/fs@0\.1\.0;/g)).toHaveLength(1);
            expect(source.slice(source.indexOf("world unused"), source.indexOf("world app"))).not.toContain(
                "jco:node/fs",
            );
            const dependency = join(root, "deps/jco-node-0.1.0/fs.wit");
            await expect(stat(dependency)).resolves.toBeDefined();
            const filesystemWit = await readFile(dependency, "utf8");
            expect(filesystemWit).toContain("access: func(");
            expect(filesystemWit).toContain("read-file: func(");
            expect(filesystemWit).toContain("writev: func(");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("switching providers preserves explicit filesystem imports and other worlds", async () => {
        const root = await getTmpDir();
        const wit = join(root, "worlds.wit");
        try {
            await writeFile(wit, "package example:filesystem;\nworld direct {}\nworld portable {}\n");
            for (const world of ["direct", "portable"]) {
                await injectNodeWitImports(wit, world, [FS_WIT_REQUIREMENT]);
            }
            const update = () =>
                injectNodeWitImports(wit, "portable", VFS_WASI_FILESYSTEM_WIT_REQUIREMENTS, {
                    removeGeneratedFsImport: true,
                });
            expect((await update()).removedImports).toEqual([FS_WIT_REQUIREMENT.witImport]);
            const source = await readFile(wit, "utf8");
            expect(source.slice(0, source.indexOf("world portable"))).toContain("import jco:node/fs@0.1.0;");
            expect(await update()).toBeUndefined();

            const manual = source.replace("world portable {", "world portable {\n  import jco:node/fs@0.1.0;");
            await writeFile(wit, manual);
            expect(await update()).toBeUndefined();
            expect(await readFile(wit, "utf8")).toBe(manual);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("componentizes sync, callback, and promise APIs through the opt-in Node host", async () => {
        const { componentPath, fixtureDir, outputDir, stderr } = await componentizeFixture({
            fixture: "node-fs",
            bundle: true,
            copy: true,
            extraArgs: ["--backend", "starlingmonkey"],
        });
        assert.include(stderr, "Jco added generated WIT import jco:node/fs@0.1.0");
        assert.include(await readFile(join(fixtureDir, "wit/component.wit"), "utf8"), "import jco:node/fs@0.1.0;");

        const { modulePath } = await transpileComponent({
            componentPath,
            name: "node-fs",
            extraArgs: ["--map", `jco:node/fs@0.1.0=${NODE_HOST}`],
        });
        const component = await import(modulePath);

        assert.deepEqual(await component.run(outputDir), {
            syncContents: "sync",
            callbackContents: "sync",
            promiseContents: "sync + promise",
            descriptorContents: "sync",
            isFile: true,
            entries: "message.txt",
        });
    }, 600_000);

    // TODO(unskip): Restore when jco-std ships the node:fs adapter for WASI preopens.
    test.skip("a filesystem command runs with only WASI imports", async () => {
        const root = await getTmpDir();
        try {
            const wit = join(root, "command.wit");
            const component = join(root, "command.wasm");
            const storage = join(root, "storage");
            await mkdir(storage);
            await writeFile(wit, "package test:fs;\nworld command { export wasi:cli/run@0.2.12; }\n");
            // Start from the world left by a direct build.
            await injectNodeWitImports(wit, undefined, [FS_WIT_REQUIREMENT, PATH_WIT_REQUIREMENT]);

            await exec(
                jcoPath,
                "componentize",
                join(COMPONENT_JS_FIXTURES_DIR, "node-vfs/command.js"),
                "--bundle",
                "--with-nodejs-vfs-via",
                "wasi-filesystem",
                "--disable",
                "http",
                "fetch-event",
                "-w",
                wit,
                "-o",
                component,
                { closeStdin: true },
            );
            const world = await componentWit(await readFile(component));
            expect(world).toContain("import wasi:filesystem/preopens@0.2.12;");
            expect(world).not.toContain("import jco:node/");
            const wasi = new WASIShim({ sandbox: { preopens: { "/tmp": storage } } });
            const { esModule } = await setupAsyncTest({
                component: { name: "filesystem-command", path: component, outputDir: root, skipInstantiation: true },
            });
            const instance = await esModule.instantiate(undefined, wasi.getImportObject());
            await instance.run.run();
            expect(await readFile(join(storage, "message"), "utf8")).toBe("from vfs and fs");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }, 600_000);
});
