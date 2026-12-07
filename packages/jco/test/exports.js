import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, suite, test } from "vitest";

import * as bundle from "@bytecodealliance/jco/bundle";
import * as componentize from "@bytecodealliance/jco/componentize";
import * as nodeBuiltins from "@bytecodealliance/jco/node-builtins";

import { getTmpDir } from "./helpers.js";

// These imports resolve through the `exports` map of package.json, as they do for a dependent
// package, so a removed or mistargeted subpath fails here.
suite("package subpath exports", () => {
    test("expose only the intended names", () => {
        expect(Object.keys(bundle).sort()).toEqual([
            "bundleComponentChunk",
            "bundleComponentSource",
            "classifyComponentSource",
            "engineCompatPlugin",
            "loadBundleConfig",
        ]);
        expect(Object.keys(componentize).sort()).toEqual(["componentize", "worldMetadataFor"]);
        expect(Object.keys(nodeBuiltins).sort()).toEqual([
            "injectNodeWitImports",
            "nodeBuiltinPlugin",
            "nodeErrorGlobals",
            "nodeGlobals",
            "witInjectionWarnings",
        ]);
    });

    test("bundle Node builtins and add their WIT imports to a world", async () => {
        const dir = await getTmpDir();
        const witDir = join(dir, "wit");
        await mkdir(witDir);
        await writeFile(join(witDir, "component.wit"), "package test:exports;\nworld component {}\n");
        await writeFile(
            join(dir, "component.js"),
            'import { readFileSync } from "node:fs";\nexport const run = () => typeof readFileSync;\n',
        );

        // Collect the WIT imports the builtin adapters need while bundling.
        const requirements = [];
        const code = await bundle.bundleComponentSource(join(dir, "component.js"), {
            inject: nodeBuiltins.nodeGlobals(),
            plugins: [
                nodeBuiltins.nodeBuiltinPlugin(await componentize.worldMetadataFor(witDir, "component"), {
                    withRequiredWitImports: (requirement) => requirements.push(requirement),
                }),
                bundle.engineCompatPlugin(),
            ],
        });
        expect(code).toContain('"jco:node/fs@0.1.0"');
        expect(requirements.map(({ witImport }) => witImport)).toContain("jco:node/fs@0.1.0");

        // The world gains exactly the imports the bundle left external.
        const injection = await nodeBuiltins.injectNodeWitImports(witDir, "component", requirements);
        expect(injection?.imports).toContain("jco:node/fs@0.1.0");
        expect(await readFile(join(witDir, "component.wit"), "utf8")).toContain("import jco:node/fs@0.1.0;");
        const { imports } = await componentize.worldMetadataFor(witDir, "component");
        expect(imports).toContainEqual(expect.objectContaining({ namespace: "jco", package: "node", interface: "fs" }));
    });
});
