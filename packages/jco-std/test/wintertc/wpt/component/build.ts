/**
 * Builds one componentize-qjs component per WPT area.
 *
 * For each area:
 *
 * 1. write `files.js` with the area's manifest (every discovered test, so one build serves any
 *    `WPT_FILTER`) and the embedded files: `testharness.js`, every test's scripts, and the
 *    resources its tests may `fetch` by relative URL (see {@link collectResources});
 * 2. write `entry.js`, which imports the WinterTC module namespace (`src/wintertc/index.ts`, or
 *    the module named by `WPT_ADAPTER`) and exports `run = createRunner(…)` from `runner.ts`;
 * 3. bundle it with Rolldown, keeping `wasi:*` and `jco:*` imports external;
 * 4. `jco componentize --backend quickjs` the bundle against `wit/world.wit`, and `wac plug` the
 *    Rust components (`wasm/wintertc-*.wasm`) for every `jco:wintertc` interface it imports;
 * 5. run the component with no test indices, which prints the globals it installs.
 *
 * Steps 4 and 5 are skipped when a component built from the same bundle and WIT already exists.
 * Output goes to `../.build/<area>/` (gitignored).
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { rolldown } from "rolldown";

import { WASM_DIR, findJco, hasCommand } from "../../tools.mjs";
import type { WptArea } from "../types.js";
import { LINE_PREFIX } from "./protocol.js";
import type { EmbeddedFiles, HelloEvent, ManifestEntry } from "./protocol.js";

/** This directory. */
const HERE = dirname(fileURLToPath(import.meta.url));

/** The jco-std package directory. */
const PACKAGE_DIR = resolve(HERE, "..", "..", "..", "..");

/** Where built components go. */
export const BUILD_DIR: string = join(HERE, "..", ".build");

/** WASI 0.3.0 WIT shipped with jco. */
const WASI_WIT_DIR = join(PACKAGE_DIR, "..", "jco", "lib", "wit", "builtin", "0.3.0");

/** The module whose exports become the test globals (overridable with `WPT_ADAPTER`). */
export const ADAPTER_PATH: string = process.env.WPT_ADAPTER
  ? resolve(process.env.WPT_ADAPTER)
  : join(PACKAGE_DIR, "src", "wintertc", "index.ts");

/** Flags that enable WASI 0.3 in wasmtime 51. */
export const WASMTIME_FLAGS: readonly string[] = [
  "-S",
  "p3=y",
  "-S",
  "http=y",
  "-W",
  "component-model-async=y",
];

/** Files in `resources/` directories that are not embedded unless a test names them. */
const NOT_RESOURCES = /\.(html?|headers|ini|md)$/;

/** Largest resource embedded. */
const MAX_RESOURCE_BYTES = 4 * 1024 * 1024;

/** A runnable test as the driver discovered it (see `WptTest` in `run.ts`). */
export interface ComponentTest {
  key: string;
  path: string;
  variant: string;
  scripts: string[];
  title?: string;
  timeoutMs: number;
}

/** A built area component. */
export interface AreaComponent {
  /** The composed component to run. */
  component: string;
  /** Global names it installs. */
  provided: Set<string>;
  /** The manifest it was built with; indices into it select tests. */
  manifest: ManifestEntry[];
}

/**
 * Why components can't be built or run here, or `null` if they can.
 *
 * @returns The missing tools, or `null`.
 */
export function missingTools(): string | null {
  const missing: string[] = [];
  if (hasCommand("wasmtime")) {
    const version = /wasmtime (\d+)\./.exec(
      execFileSync("wasmtime", ["--version"], { encoding: "utf8" }),
    );
    if (version === null || Number(version[1]) < 51) {
      missing.push("wasmtime 51 or later");
    }
  } else {
    missing.push("wasmtime");
  }
  for (const command of ["wac", "wasm-tools"]) {
    if (!hasCommand(command)) {
      missing.push(command);
    }
  }
  if (findJco() === null) {
    missing.push("jco 1.42+ (set JCO_BIN)");
  }
  // Every `jco:wintertc` component the runner world may import has to be built.
  const world = readFileSync(join(HERE, "wit", "world.wit"), "utf8");
  const components = [...world.matchAll(/import jco:wintertc\/([a-z-]+)@0\.1\.0;/g)].map(
    (match) => `wintertc-${match[1]}.wasm`,
  );
  if (components.some((name) => !existsSync(join(WASM_DIR, name)))) {
    missing.push("the Rust components (node scripts/build-wintertc-components.mjs)");
  }
  return missing.length > 0 ? missing.join(", ") : null;
}

/**
 * Run a command and fail with its output if it fails.
 *
 * @param command - Program to run.
 * @param args - Its arguments.
 * @returns Its stdout.
 */
function runCommand(command: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${command} ${args.join(" ")} failed:\n${stdout}${stderr}`));
        } else {
          resolvePromise(stdout);
        }
      },
    );
  });
}

let witPromise: Promise<string> | undefined;

/**
 * Write the WIT package once per run: `world.wit` plus its dependencies.
 *
 * @returns The WIT directory.
 */
function prepareWit(): Promise<string> {
  witPromise ??= (async (): Promise<string> => {
    const dir = join(BUILD_DIR, "wit");
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(dir, "deps"), { recursive: true });
    await cp(join(HERE, "wit", "world.wit"), join(dir, "world.wit"));
    for (const name of await readdir(WASI_WIT_DIR)) {
      await cp(join(WASI_WIT_DIR, name), join(dir, "deps", name), { recursive: true });
    }
    await cp(join(PACKAGE_DIR, "wit", "wintertc-0.1.0"), join(dir, "deps", "jco-wintertc"), {
      recursive: true,
    });
    return dir;
  })();
  return witPromise;
}

/**
 * Whether a test file starts with a `"use strict"` directive.
 *
 * @param source - The file's source.
 * @returns True if it does.
 */
function isStrict(source: string): boolean {
  return /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(["'])use strict\1/.test(source);
}

/**
 * The names a script declares at top level with `function` or `var`, found by their declarations
 * starting at column 0 (WPT scripts don't indent top-level code).
 *
 * @param source - The script.
 * @returns The names, without duplicates.
 */
function topLevelDeclarations(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(
    /^(?:(?:async\s+)?function\s*\*?\s*|var\s+)([A-Za-z_$][\w$]*)/gm,
  )) {
    names.add(match[1]!);
  }
  return [...names];
}

/**
 * List the files under a directory, recursively.
 *
 * @param directory - Absolute directory path.
 * @returns Absolute file paths.
 */
function listFiles(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

/**
 * The files the area's tests may `fetch` by relative URL:
 *
 * - every string literal in their scripts that names an existing file (relative to the test, or
 *   to the WPT root if it starts with `/`), whatever its type, since the WPT server would serve it;
 * - every file in a `resources/` directory under the area's root or directly under one of its
 *   ancestors (such as `fetch/api/resources/` for `fetch/api/response`), since tests often build
 *   those URLs from a prefix and a name;
 * - `interfaces/<name>.idl` for every string literal `<name>` that has one, for `idl_test`.
 *
 * @param wptRoot - The WPT checkout.
 * @param area - The area.
 * @param tests - Its tests.
 * @returns Paths relative to the WPT root.
 */
function collectResources(wptRoot: string, area: WptArea, tests: ComponentTest[]): Set<string> {
  const found = new Set<string>();
  const consider = (absolute: string, anyType: boolean): void => {
    const path = relative(wptRoot, absolute).split(sep).join("/");
    if (path.startsWith("..") || (!anyType && NOT_RESOURCES.test(path)) || !existsSync(absolute)) {
      return;
    }
    const stats = statSync(absolute);
    if (stats.isFile() && stats.size <= MAX_RESOURCE_BYTES) {
      found.add(path);
    }
  };

  for (const test of tests) {
    const testDir = dirname(join(wptRoot, test.path));
    for (const script of test.scripts) {
      const file = join(wptRoot, script);
      const source = existsSync(file) ? readFileSync(file, "utf8") : "";
      for (const match of source.matchAll(/["'`]([^"'`\s${}]+?)(?:[?#][^"'`]*)?["'`]/g)) {
        const literal = match[1]!;
        if (/^[a-z][a-z0-9+.-]*:/i.test(literal)) {
          continue;
        }
        if (/^[a-z0-9-]+$/i.test(literal)) {
          consider(join(wptRoot, "interfaces", `${literal}.idl`), true);
        } else if (/\.[a-z0-9]+$/i.test(literal)) {
          consider(literal.startsWith("/") ? join(wptRoot, literal) : join(testDir, literal), true);
        }
      }
    }
  }

  const directories = [area.root];
  for (let parent = dirname(area.root); parent !== "." && parent !== ""; parent = dirname(parent)) {
    directories.push(join(parent, "resources"));
  }
  for (const directory of directories) {
    for (const file of listFiles(join(wptRoot, directory))) {
      if (relative(wptRoot, file).split(sep).includes("resources")) {
        consider(file, false);
      }
    }
  }
  return found;
}

/**
 * Write `files.js` and `entry.js` for an area.
 *
 * @param wptRoot - The WPT checkout.
 * @param area - The area.
 * @param tests - Every test of the area.
 * @param dir - The area's build directory.
 * @returns The manifest and the entry module path.
 */
async function writeSources(
  wptRoot: string,
  area: WptArea,
  tests: ComponentTest[],
  dir: string,
): Promise<{ manifest: ManifestEntry[]; entry: string }> {
  const files: EmbeddedFiles = { scripts: {}, declarations: {}, resources: {} };
  const harness = "resources/testharness.js";
  files.scripts[harness] = readFileSync(join(wptRoot, harness), "utf8");
  const manifest: ManifestEntry[] = tests.map((test) => {
    for (const script of test.scripts) {
      const file = join(wptRoot, script);
      files.scripts[script] ??= existsSync(file)
        ? readFileSync(file, "utf8")
        : `throw new Error("/${script} is not in the WPT subset");`;
    }
    return {
      key: test.key,
      path: test.path,
      variant: test.variant,
      title: test.title,
      scripts: test.scripts,
      strict: isStrict(files.scripts[test.path]!),
      timeoutMs: test.timeoutMs,
    };
  });
  for (const [script, source] of Object.entries(files.scripts)) {
    const names = topLevelDeclarations(source);
    if (names.length > 0) {
      files.declarations[script] = names;
    }
  }
  for (const path of [...collectResources(wptRoot, area, tests)].sort()) {
    files.resources[path] = readFileSync(join(wptRoot, path)).toString("base64");
  }

  await writeFile(
    join(dir, "files.js"),
    `export const manifest = ${JSON.stringify(manifest)};\n` +
      `export const files = ${JSON.stringify(files)};\n`,
  );
  const entry = join(dir, "entry.js");
  await writeFile(
    entry,
    [
      `import * as api from ${JSON.stringify(ADAPTER_PATH)};`,
      `import { createRunner } from ${JSON.stringify(join(HERE, "runner.ts"))};`,
      'import { files, manifest } from "./files.js";',
      "export const run = createRunner({ api, manifest, files });",
      "",
    ].join("\n"),
  );
  return { manifest, entry };
}

/**
 * Bundle an entry and its imports into one ES module.
 *
 * @param entry - The entry file.
 * @param out - The bundle to write.
 * @returns Resolves once written.
 */
async function bundle(entry: string, out: string): Promise<void> {
  const build = await rolldown({
    input: entry,
    platform: "neutral",
    external: (id: string): boolean => /^(wasi|jco):/.test(id),
    // The sources import `.ts` files by their `.js` names.
    resolve: { extensionAlias: { ".js": [".ts", ".js"] } },
    logLevel: "silent",
  });
  try {
    await build.write({ file: out, format: "esm", codeSplitting: false });
  } finally {
    await build.close();
  }
}

/**
 * Run a component with no test indices and read the globals from its `hello` line.
 *
 * @param component - The component.
 * @returns The globals it installs.
 */
async function readHello(component: string): Promise<Set<string>> {
  const stdout = await runCommand("wasmtime", ["run", ...WASMTIME_FLAGS, component]);
  for (const line of stdout.split("\n")) {
    if (line.startsWith(LINE_PREFIX)) {
      const event = JSON.parse(line.slice(LINE_PREFIX.length)) as HelloEvent;
      if (event.event === "hello") {
        return new Set(event.provided);
      }
    }
  }
  throw new Error(`${component} printed no hello line:\n${stdout}`);
}

/**
 * Build (or reuse) an area's component.
 *
 * @param wptRoot - The WPT checkout.
 * @param area - The area.
 * @param tests - Every test of the area, in manifest order.
 * @returns The component.
 */
export async function buildArea(
  wptRoot: string,
  area: WptArea,
  tests: ComponentTest[],
): Promise<AreaComponent> {
  const dir = join(BUILD_DIR, area.name);
  await mkdir(dir, { recursive: true });
  const wit = await prepareWit();
  const { manifest, entry } = await writeSources(wptRoot, area, tests, dir);
  const bundled = join(dir, "bundle.js");
  await bundle(entry, bundled);

  const hash = createHash("sha256")
    .update(readFileSync(bundled))
    .update(readFileSync(join(wit, "world.wit")))
    .digest("hex")
    .slice(0, 16);
  const composed = join(dir, `${area.name}-${hash}.wasm`);
  if (!existsSync(composed)) {
    for (const stale of readdirSync(dir).filter((name) => name.endsWith(".wasm"))) {
      await rm(join(dir, stale), { force: true });
    }
    const component = join(dir, "unplugged.wasm");
    await runCommand(process.execPath, [
      findJco() as string,
      "componentize",
      bundled,
      "--backend",
      "quickjs",
      "-w",
      wit,
      "-n",
      "wpt",
      "-o",
      component,
    ]);
    const witText = await runCommand("wasm-tools", ["component", "wit", component]);
    const plugs = [...witText.matchAll(/import jco:wintertc\/([a-z-]+)@0\.1\.0;/g)].flatMap(
      (match) => ["--plug", join(WASM_DIR, `wintertc-${match[1]}.wasm`)],
    );
    const partial = `${composed}.partial`;
    await runCommand("wac", ["plug", component, ...plugs, "-o", partial]);
    await cp(partial, composed);
    await rm(partial, { force: true });
    await rm(component, { force: true });
  }
  return { component: composed, provided: await readHello(composed), manifest };
}
