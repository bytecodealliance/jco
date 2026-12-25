import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, test } from "vitest";

import { copyWitWithoutImports } from "../../src/wit/prune.js";
import { getTmpDir } from "../helpers.js";

test.concurrent("copies a WIT package without the removed imports", async () => {
    const world = `package example:app@1.0.0;
interface local { get: func() -> u32; }
world base {
  @since(version = 1.0.0)
  import jco:node/dns@0.1.0;
  @since(version = 1.0.0)
  import local;
}
world app {
  include base;
  // import jco:node/timers@0.1.0;
  import jco:node/timers@0.1.0;
  import clock: wasi:clocks/monotonic-clock@0.2.12;
  import log: func(message: string);
  import inline: interface { get: func() -> u32; }
  import wasi:random/random@0.2.12;
  export jco:node/timers-callbacks@0.1.0;
  export run: func();
}
`;
    const root = await getTmpDir();
    const files = {
        "wit/app.wit": world,
        "wit/deps/dep/dep.wit": "package a:dep@0.1.0;\ninterface x {}\nworld w { import x; }\n",
        "wit/deps/single.wit": "package a:single@0.1.0;\n",
    };
    for (const [name, source] of Object.entries(files)) {
        await mkdir(dirname(join(root, name)), { recursive: true });
        await writeFile(join(root, name), source);
    }
    const removed = [
        "jco:node/dns@0.1.0",
        "jco:node/timers@0.1.0",
        "example:app/local@1.0.0",
        "wasi:clocks/monotonic-clock@0.2.12",
        "log",
        "inline",
        "a:dep/x@0.1.0",
    ];
    await copyWitWithoutImports(join(root, "wit"), join(root, "out"), (name) => removed.includes(name));

    const copied = await readFile(join(root, "out/app.wit"), "utf8");
    const declarations = copied.split("\n").map((line) => line.trim());
    expect(declarations.filter((line) => /^(?:@|import|export|include|\/\/)/.test(line))).toEqual([
        "include base;",
        "// import jco:node/timers@0.1.0;",
        "import wasi:random/random@0.2.12;",
        "export run: func();",
    ]);
    expect(await readFile(join(root, "out/deps/dep/dep.wit"), "utf8")).not.toContain("import x");
    expect(await readFile(join(root, "out/deps/single.wit"), "utf8")).toContain("a:single");
    expect(await readFile(join(root, "wit/app.wit"), "utf8")).toBe(world);
});
