import { copyFile, cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "vitest";

import { nodeBuiltinPlugin } from "../../src/node-builtins/index.js";
import { injectNodeWitImports } from "../../src/node-wit.js";
import { worldMetadataFor } from "../../src/cmd/componentize.js";
import { generateBundleImporting } from "../common.js";
import { componentizeFixture, exec, getTmpDir, jcoPath, linkWorkspaceNodeModules } from "../helpers.js";

// TODO(unskip): Restore on JSPI hosts once jco-transpile accounts for pending host callbacks
// before declaring a Preview 3 HTTP command deadlocked. Version 0.25.0 traps before dispatch.
test.concurrent.skip(
    "a P3 Node command serves HTTP after its run export returns",
    async () => {
        const root = await getTmpDir();
        try {
            await linkWorkspaceNodeModules(root);
            const { componentPath, fixtureDir } = await componentizeFixture({
                fixture: "node-http-server",
                entry: "p3.js",
                wit: "wit-p3",
                bundle: true,
                outputDir: root,
                extraArgs: ["--backend", "qjs"],
            });
            await copyFile(join(fixtureDir, "p3-host.mjs"), join(root, "host.mjs"));
            const { stdout } = await exec(
                jcoPath,
                "run",
                componentPath,
                "--jco-dir",
                root,
                "--jco-map",
                "jco:node/http@0.1.0=./host.mjs",
                "jco:node/timers@0.1.0=./host.mjs",
                "jco-fixtures:node-http-command/driver=./host.mjs",
                "wasi:random/random@0.3.0=./host.mjs",
            );
            expect(stdout.trim()).toBe("POST /p3: hello");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
    120_000,
);

test.concurrent.each(["world", "option"])("installs P3 path providers selected by %s", async (selection) => {
    const root = await getTmpDir();
    try {
        const source = new URL("../fixtures/componentize/node-http-server/wit-p3", import.meta.url);
        await cp(source, root, { recursive: true });
        const world = join(root, "world.wit");
        const runExport = selection === "world" ? "export wasi:cli/run@0.3.0;" : "";
        await writeFile(world, `package test:p3; world component { ${runExport} }`);
        const requirements = [];
        const plugin = nodeBuiltinPlugin(await worldMetadataFor(root), {
            wasiVersion: selection === "option" ? "0.3.x" : undefined,
            withRequiredWitImports: (requirement) => requirements.push(requirement),
        });
        expect(plugin.resolveId("node:path")).toContain("@0.3.0");
        generateBundleImporting(plugin, "wasi:cli/environment@0.3.0");
        expect(requirements).toHaveLength(1);
        await injectNodeWitImports(root, undefined, requirements);
        expect((await worldMetadataFor(root)).imports).toContainEqual(
            expect.objectContaining({
                package: "cli",
                interface: "environment",
                version: expect.objectContaining({ minor: 3n }),
            }),
        );
        expect(await injectNodeWitImports(root, undefined, requirements)).toBeUndefined();
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
