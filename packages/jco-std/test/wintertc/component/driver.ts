/**
 * Builds a unit test file into a WASI 0.3 component, runs it and registers its results as vitest
 * tests.
 *
 * Build, per test file:
 *
 * 1. bundle the file with Rolldown into one ES module, with `vitest` aliased to the in-component
 *    harness (`harness/vitest.ts`) and the harness's `wasi:cli/run` export (`harness/main.ts`)
 *    added; `wasi:*` and `jco:*` imports stay external;
 * 2. `jco componentize --backend quickjs` it against a world of `wit/world.wit`: `unit`, or
 *    `unit-crypto` if the bundle imports `jco:wintertc/crypto`;
 * 3. `wac plug` the Rust components (`wasm/wintertc-*.wasm`) for the `jco:wintertc` interfaces
 *    the component imports and a Rust component implements.
 *
 * The component runs under wasmtime, unless it imports a `jco:wintertc` interface that only a host
 * provides (`crypto`): then it runs in Node.js with `jco run`, which maps that import to jco-std's
 * Node.js implementation (`src/wintertc/host/node/`).
 *
 * Builds are cached in `.build/` by a hash of the bundle, the WIT and the tool versions (and, for
 * the composed component, of the Rust components), so a rerun only bundles.
 *
 * Each run gets its own Node peer (`peer.ts`): an HTTP server whose URLs are passed in the
 * component's environment and which receives the component's output as it arrives, for tests that
 * need Node (interoperability checks, scripted HTTP exchanges, reading their own stdout).
 *
 * The component prints one `RESULT_PREFIX` line per result (see `harness/main.ts`), which
 * `registerComponentTests` turns into one vitest test each, nested in `describe` blocks as in the
 * test file.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { rolldown } from "rolldown";

import { startPeer } from "./peer.ts";

// @ts-expect-error -- plain JavaScript module without declarations
import { HOST_MODULES, WASM_DIR, findJco, hasCommand, nodeHostCommand } from "../tools.mjs";

/** This directory. */
const COMPONENT_DIR = fileURLToPath(new URL(".", import.meta.url));

/** The jco-std package directory. */
const PACKAGE_DIR = join(COMPONENT_DIR, "..", "..", "..");

/** The repository root. */
const REPO_DIR = join(PACKAGE_DIR, "..", "..");

/** The in-component harness. */
const HARNESS_DIR = join(COMPONENT_DIR, "harness");

/** Where builds are cached. */
const BUILD_DIR = join(COMPONENT_DIR, ".build");

/** WASI 0.3.0 WIT shipped with jco. */
const WASI_WIT_DIR = join(REPO_DIR, "packages", "jco", "lib", "wit", "builtin", "0.3.0");

/** The `jco:wintertc` WIT. */
const WINTERTC_WIT_DIR = join(PACKAGE_DIR, "wit", "wintertc-0.1.0");

/** The world the test components target. */
const WORLD_WIT = join(COMPONENT_DIR, "wit", "world.wit");

/** Starts every result line; must match `harness/main.ts`. */
const RESULT_PREFIX = "##wintertc-test## ";

/** Rust components a test component may import. */
const RUST_COMPONENTS = ["encoding"];

/** Flags that run a WASI 0.3 command with outgoing HTTP in wasmtime 51. */
const WASMTIME_FLAGS = [
  "run",
  "-S",
  "p3=y,http=y,inherit-network=y",
  "-W",
  "component-model-async=y",
];

/** A built test component. */
export interface BuiltComponent {
  /** The bundled ES module. */
  bundle: string;
  /** The component before plugging. */
  component: string;
  /** The component with the Rust components plugged in; the one to run. */
  composed: string;
  /** The `jco:wintertc` interfaces plugged in. */
  plugged: string[];
  /** The `jco:wintertc` interfaces left for the host to provide. */
  hosted: string[];
}

/** One result line, as written by `harness/main.ts`. */
export interface TestReport {
  type: "test" | "hook";
  path: string[];
  name: string;
  state: "pass" | "fail" | "skip" | "todo";
  duration: number;
  error?: ReportedError;
}

/** A failure, as serialized by the harness. */
export interface ReportedError {
  name: string;
  message: string;
  stack?: string;
  actual?: string;
  expected?: string;
}

/** The outcome of running a test component. */
export interface RunOutcome {
  /** The results, in order. */
  reports: TestReport[];
  /** Whether the harness finished (printed its `done` line). */
  finished: boolean;
  /** Why the harness itself failed, if it did. */
  crash: string | null;
  /** The exit code (`null` if killed). */
  code: number | null;
  /** stdout without the result lines. */
  stdout: string;
  stderr: string;
}

/** Options for running a test component. */
export interface RunOptions {
  /** Environment variables for the component. */
  env?: Record<string, string>;
  /** Kill the run after this many milliseconds (default 120 000). */
  timeout?: number;
  /** Receives the component's output as it arrives. */
  onOutput?: (target: "stdout" | "stderr", text: string) => void;
  /**
   * Leave the `jco:wintertc` interfaces the component needs from its host to jco's default map,
   * instead of mapping them to this package's sources.
   */
  defaultHostMap?: boolean;
  /** Where `jco run` keeps what it transpiles the component to, and resolves its imports from. */
  jcoDir?: string;
}

/**
 * SHA-256 of some strings or buffers, hex.
 *
 * @param parts - What to hash.
 * @returns The digest.
 */
function hash(...parts: (string | Uint8Array)[]): string {
  const digest = createHash("sha256");
  for (const part of parts) {
    digest.update(part);
    digest.update("\0");
  }
  return digest.digest("hex");
}

/**
 * Why component tests can't run here, or `null` if they can.
 *
 * @returns The reason, or `null`.
 */
export function skipReason(): string | null {
  const missing: string[] = [];
  if (!hasCommand("wasmtime")) {
    missing.push("wasmtime 51 or later");
  }
  for (const command of ["wac", "wasm-tools"]) {
    if (!hasCommand(command)) {
      missing.push(command);
    }
  }
  if (findJco() === null) {
    missing.push("jco 1.42+ (set JCO_BIN)");
  }
  const absent = RUST_COMPONENTS.filter(
    (name) => !existsSync(join(WASM_DIR, `wintertc-${name}.wasm`)),
  );
  if (absent.length > 0) {
    missing.push(
      `wasm/wintertc-{${absent.join(",")}}.wasm (run node scripts/build-wintertc-components.mjs)`,
    );
  }
  return missing.length === 0 ? null : `missing ${missing.join(", ")}`;
}

/** The result of a finished process. */
interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a command to completion.
 *
 * @param command - The program.
 * @param args - Its arguments.
 * @param timeout - Kill it after this many milliseconds.
 * @param onOutput - Receives the output as it arrives.
 * @param env - The environment, if not this process's.
 * @returns Its exit code and output.
 */
function runProcess(
  command: string,
  args: string[],
  timeout: number,
  onOutput?: (target: "stdout" | "stderr", text: string) => void,
  env?: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout.push(Buffer.from(chunk));
      onOutput?.("stdout", chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr.push(Buffer.from(chunk));
      onOutput?.("stderr", chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

/**
 * Run a build step and fail with its output if it fails.
 *
 * @param command - The program.
 * @param args - Its arguments.
 * @returns Its stdout.
 */
async function step(command: string, args: string[]): Promise<string> {
  const result = await runProcess(command, args, 600_000);
  if (result.code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${String(result.code)}):\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

/**
 * Write a file atomically: to a temporary name, then renamed, so concurrent builds never see a
 * partial file.
 *
 * @param path - The destination.
 * @param write - Writes the file at the temporary path it is given.
 * @returns A promise that settles once the file is in place.
 */
async function writeAtomically(
  path: string,
  write: (temporary: string) => Promise<void>,
): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await write(temporary);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Every file under a directory, sorted, as `[relative path, contents]`.
 *
 * @param dir - The directory.
 * @param prefix - Prefix for the relative paths.
 * @returns The files.
 */
async function treeContents(dir: string, prefix = ""): Promise<[string, Buffer][]> {
  const files: [string, Buffer][] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await treeContents(path, `${prefix}${entry.name}/`)));
    } else {
      files.push([`${prefix}${entry.name}`, await readFile(path)]);
    }
  }
  return files;
}

/**
 * Assemble the WIT package (the world plus its dependencies) once per content hash.
 *
 * @returns The WIT directory and its content hash.
 */
async function prepareWit(): Promise<{ dir: string; key: string }> {
  const wasi = await treeContents(WASI_WIT_DIR);
  const wintertc = await treeContents(WINTERTC_WIT_DIR);
  const world = await readFile(WORLD_WIT);
  const key = hash(world, ...[...wasi, ...wintertc].flat()).slice(0, 16);
  const dir = join(BUILD_DIR, `wit-${key}`);
  if (!existsSync(dir)) {
    await mkdir(BUILD_DIR, { recursive: true });
    await writeAtomically(dir, async (temporary) => {
      await mkdir(join(temporary, "deps"), { recursive: true });
      await cp(WORLD_WIT, join(temporary, "world.wit"));
      for (const name of await readdir(WASI_WIT_DIR)) {
        await cp(join(WASI_WIT_DIR, name), join(temporary, "deps", name), { recursive: true });
      }
      await cp(WINTERTC_WIT_DIR, join(temporary, "deps", "jco-wintertc"), { recursive: true });
    }).catch((error: unknown) => {
      // Another worker may have created it first.
      if (!existsSync(dir)) {
        throw error;
      }
    });
  }
  return { dir, key };
}

/**
 * What identifies the componentize toolchain: jco's CLI file and package manifest.
 *
 * @param jco - Path to `jco.js`.
 * @returns A fingerprint.
 */
function toolchainFingerprint(jco: string): string {
  const stats = statSync(jco);
  const manifest = join(dirname(dirname(jco)), "package.json");
  return hash(
    jco,
    String(stats.size),
    String(stats.mtimeMs),
    existsSync(manifest) ? readFileSync(manifest) : "",
  );
}

/** A bundled test file. */
interface Bundle {
  code: string;
  map: string;
}

/**
 * Bundle a test file with the harness into one ES module.
 *
 * @param testFile - The test file.
 * @returns The code and its source map.
 */
async function bundleTestFile(testFile: string): Promise<Bundle> {
  const entry = `\0wintertc-unit-entry:${testFile}`;
  const build = await rolldown({
    input: entry,
    platform: "neutral",
    external: (id) => /^(wasi|jco):/.test(id),
    resolve: {
      alias: { vitest: join(HARNESS_DIR, "vitest.ts") },
      // The sources import `.ts` files by their `.js` names.
      extensionAlias: { ".js": [".ts", ".js"] },
    },
    plugins: [
      {
        name: "wintertc-unit-entry",
        resolveId(id) {
          return id === entry ? entry : null;
        },
        load(id) {
          if (id !== entry) {
            return null;
          }
          // The test file registers its tests; the harness exports `wasi:cli/run`.
          return [
            `import ${JSON.stringify(testFile)};`,
            `export { run } from ${JSON.stringify(join(HARNESS_DIR, "main.ts"))};`,
          ].join("\n");
        },
      },
    ],
  });
  try {
    // Named as if in `BUILD_DIR`, so the map's sources are relative to it.
    const { output } = await build.generate({
      file: join(BUILD_DIR, "bundle.js"),
      format: "esm",
      sourcemap: true,
      // One module: dynamic imports in tests are inlined.
      codeSplitting: false,
    });
    const [chunk] = output;
    return { code: chunk.code, map: chunk.map === null ? "" : chunk.map.toString() };
  } finally {
    await build.close();
  }
}

/**
 * The `jco:wintertc` interfaces a component imports.
 *
 * @param component - The component file.
 * @returns Interface names, such as `url`.
 */
async function wintertcImports(component: string): Promise<string[]> {
  const wit = await step("wasm-tools", ["component", "wit", component]);
  const names = new Set<string>();
  for (const match of wit.matchAll(/import jco:wintertc\/([a-z-]+)@0\.1\.0;/g)) {
    names.add(match[1] ?? "");
  }
  return [...names].sort();
}

/**
 * Build (or reuse) the component for a test file.
 *
 * @param testFile - Absolute path of the test file.
 * @returns The built component.
 */
export async function buildTestComponent(testFile: string): Promise<BuiltComponent> {
  const jco = findJco() as string | null;
  if (jco === null) {
    throw new Error("no jco 1.42+ found; set JCO_BIN to jco.js");
  }
  const wit = await prepareWit();
  const { code, map } = await bundleTestFile(testFile);
  // componentize-qjs keeps every import of the world, so only tests of `crypto` get its import.
  const world = code.includes('"jco:wintertc/crypto@0.1.0"') ? "unit-crypto" : "unit";
  const key = hash(code, wit.key, world, toolchainFingerprint(jco)).slice(0, 24);
  const prefix = `${basename(testFile, ".ts")}-`;
  const dir = join(BUILD_DIR, `${prefix}${key}`);
  await mkdir(dir, { recursive: true });

  // Drop this file's older builds.
  for (const name of await readdir(BUILD_DIR)) {
    if (
      name.startsWith(prefix) &&
      /^[0-9a-f]{24}$/.test(name.slice(prefix.length)) &&
      join(BUILD_DIR, name) !== dir
    ) {
      await rm(join(BUILD_DIR, name), { recursive: true, force: true });
    }
  }

  // Bundle and unplugged component, cached by the bundle's hash.
  const bundle = join(dir, "bundle.js");
  const component = join(dir, "component.wasm");
  if (!existsSync(component)) {
    await writeFile(bundle, code);
    await writeFile(`${bundle}.map`, map);
    await writeAtomically(component, (temporary) =>
      step(process.execPath, [
        jco,
        "componentize",
        bundle,
        "--backend",
        "quickjs",
        "-w",
        wit.dir,
        "-n",
        world,
        "-o",
        temporary,
      ]).then(() => undefined),
    );
  }

  // Composed component, cached by the Rust components' contents too.
  const imported = await wintertcImports(component);
  const hosted = imported.filter((name) => name in HOST_MODULES);
  const plugged = imported.filter((name) => !(name in HOST_MODULES));
  const plugs = plugged.map((name) => join(WASM_DIR as string, `wintertc-${name}.wasm`));
  const plugKey = hash(...plugs.map((path) => readFileSync(path))).slice(0, 16);
  const composed = join(dir, `composed-${plugKey}.wasm`);
  if (!existsSync(composed)) {
    await writeAtomically(composed, (temporary) =>
      step("wac", [
        "plug",
        component,
        ...plugs.flatMap((path) => ["--plug", path]),
        "-o",
        temporary,
      ]).then(() => undefined),
    );
  }
  return { bundle, component, composed, plugged, hosted };
}

/**
 * Split a component's stdout into result lines and other output.
 *
 * @param stdout - The output.
 * @returns The results, whether the harness finished, why it crashed, and the other output.
 */
export function parseOutput(stdout: string): {
  reports: TestReport[];
  finished: boolean;
  crash: string | null;
  other: string;
} {
  const reports: TestReport[] = [];
  let finished = false;
  let crash: string | null = null;
  const other: string[] = [];
  for (const line of stdout.split("\n")) {
    const at = line.indexOf(RESULT_PREFIX);
    if (at === -1) {
      other.push(line);
      continue;
    }
    if (at > 0) {
      other.push(line.slice(0, at));
    }
    const record = JSON.parse(line.slice(at + RESULT_PREFIX.length)) as {
      type: string;
      message?: string;
      stack?: string;
    };
    if (record.type === "done") {
      finished = true;
    } else if (record.type === "crash") {
      crash = `${record.message ?? ""}\n${record.stack ?? ""}`;
    } else {
      reports.push(record as TestReport);
    }
  }
  return { reports, finished, crash, other: other.join("\n").trim() };
}

/**
 * Run a built test component: under wasmtime, or in Node.js with `jco run` if the host has to
 * provide some of its `jco:wintertc` imports.
 *
 * @param built - The component.
 * @param options - Environment and time limit.
 * @returns The results.
 */
export async function runTestComponent(
  built: Pick<BuiltComponent, "composed" | "hosted">,
  options: RunOptions = {},
): Promise<RunOutcome> {
  const timeout = options.timeout ?? 120_000;
  let result: ProcessResult;
  if (built.hosted.length === 0) {
    const env = Object.entries(options.env ?? {}).flatMap(([name, value]) => [
      "--env",
      `${name}=${value}`,
    ]);
    result = await runProcess(
      "wasmtime",
      [...WASMTIME_FLAGS, ...env, built.composed],
      timeout,
      options.onOutput,
    );
  } else {
    const mapped = options.defaultHostMap ? [] : built.hosted;
    const [command, args] = nodeHostCommand(built.composed, mapped, [], options.jcoDir) as [
      string,
      string[],
    ];
    result = await runProcess(command, args, timeout, options.onOutput, {
      ...process.env,
      ...options.env,
    });
  }
  const parsed = parseOutput(result.stdout);
  return {
    reports: parsed.reports,
    finished: parsed.finished,
    crash: parsed.crash,
    code: result.code,
    stdout: parsed.other,
    stderr: result.stderr,
  };
}

/** Decoded source map: per generated line, segments of [column, source, line, column]. */
interface DecodedMap {
  sources: string[];
  lines: number[][][];
}

/** Base64 digit values for VLQ decoding. */
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Decode a source map's `mappings` (absolute values, 0-based).
 *
 * @param map - The source map JSON.
 * @param mapDir - The directory the map's `sources` are relative to.
 * @returns The decoded map.
 */
function decodeSourceMap(map: string, mapDir: string): DecodedMap {
  const parsed = JSON.parse(map) as { sources: string[]; sourceRoot?: string; mappings: string };
  const sources = parsed.sources.map((source) =>
    source.startsWith("/") ? source : join(mapDir, parsed.sourceRoot ?? "", source),
  );
  const state = [0, 0, 0, 0];
  const lines = parsed.mappings.split(";").map((line) => {
    state[0] = 0;
    return line
      .split(",")
      .filter((segment) => segment !== "")
      .map((segment) => {
        const values: number[] = [];
        let value = 0;
        let shift = 0;
        for (const char of segment) {
          const digit = BASE64.indexOf(char);
          value += (digit & 31) << shift;
          if (digit & 32) {
            shift += 5;
          } else {
            values.push(value & 1 ? -(value >>> 1) : value >>> 1);
            value = 0;
            shift = 0;
          }
        }
        values.forEach((delta, index) => {
          state[index] = (state[index] ?? 0) + delta;
        });
        return state.slice(0, Math.max(values.length, 1));
      });
  });
  return { sources, lines };
}

/**
 * Rewrite stack frames that point into the bundle to the original sources.
 *
 * @param stack - The stack from the component.
 * @param map - The bundle's decoded source map, if any.
 * @param bundle - The bundle's path, used in the rewritten frames when unmapped.
 * @returns The rewritten frames (without the first, message line).
 */
function mapStack(stack: string, map: DecodedMap | null, bundle: string): string {
  return (
    stack
      .split("\n")
      .filter((line) => /^\s*at /.test(line))
      .map((line) =>
        line.replace(
          /\(?([^\s()]*?):(\d+)(?::(\d+))?\)?$/,
          (whole, _file: string, lineText: string, columnText: string | undefined) => {
            const line0 = Number(lineText) - 1;
            const column0 = Number(columnText ?? "1") - 1;
            const segments = map?.lines[line0];
            if (map === null || segments === undefined) {
              return `(${bundle}:${lineText}:${columnText ?? "1"})`;
            }
            let best: number[] | undefined;
            for (const segment of segments) {
              if ((segment[0] ?? 0) <= column0 && segment.length >= 4) {
                best = segment;
              }
            }
            if (best === undefined) {
              return whole;
            }
            return `(${map.sources[best[1] ?? 0] ?? bundle}:${(best[2] ?? 0) + 1}:${(best[3] ?? 0) + 1})`;
          },
        ),
      )
      // Harness frames are noise in a test failure.
      .filter((line) => !line.includes(HARNESS_DIR))
      .join("\n")
  );
}

/** An error rebuilt from a component's report, with the fields vitest uses for diffs. */
class ComponentTestError extends Error {
  actual?: string;
  expected?: string;
}

/**
 * Turn a reported error into an `Error` for vitest.
 *
 * @param reported - The reported error.
 * @param map - The bundle's decoded source map, if any.
 * @param bundle - The bundle's path.
 * @returns The error.
 */
function toError(
  reported: ReportedError,
  map: DecodedMap | null,
  bundle: string,
): ComponentTestError {
  const error = new ComponentTestError(reported.message);
  error.name = reported.name;
  error.stack = `${reported.name}: ${reported.message}\n${mapStack(reported.stack ?? "", map, bundle)}`;
  if (reported.actual !== undefined && reported.expected !== undefined) {
    error.actual = reported.actual;
    error.expected = reported.expected;
  }
  return error;
}

/** Results grouped by `describe` path, in the order they were reported. */
interface ReportTree {
  suites: Map<string, ReportTree>;
  /** Tests and failed hooks, and the order of suites among them. */
  items: (TestReport | { suite: string })[];
}

/**
 * Group results by their `describe` path.
 *
 * @param reports - The results.
 * @returns The tree.
 */
function groupReports(reports: TestReport[]): ReportTree {
  const root: ReportTree = { suites: new Map(), items: [] };
  for (const report of reports) {
    let node = root;
    for (const name of report.path) {
      let child = node.suites.get(name);
      if (child === undefined) {
        child = { suites: new Map(), items: [] };
        node.suites.set(name, child);
        node.items.push({ suite: name });
      }
      node = child;
    }
    node.items.push(report);
  }
  return root;
}

/**
 * Build and run a unit test file's component, then register one vitest test per result. Called
 * from the module that the vitest config substitutes for the test file.
 *
 * @param testFile - Absolute path of the test file.
 * @param options - How to run the component.
 * @returns A promise that settles once the tests are registered.
 */
export async function registerComponentTests(
  testFile: string,
  options: RunOptions = {},
): Promise<void> {
  const { describe, test } = await import("vitest");
  const reason = skipReason();
  if (reason !== null && process.env.WINTERTC_REQUIRE_TOOLS) {
    throw new Error(`component tests can't run (WINTERTC_REQUIRE_TOOLS): ${reason}`);
  }
  if (reason !== null) {
    test.skip(`component tests (skipped: ${reason})`);
    return;
  }

  let built: BuiltComponent;
  let outcome: RunOutcome;
  try {
    built = await buildTestComponent(testFile);
    // The component reaches the Node peer (see `peer.ts`) at the URLs in its environment.
    const peer = await startPeer();
    try {
      outcome = await runTestComponent(built, {
        ...options,
        env: { ...peer.env, ...options.env },
        onOutput: (target, text) => peer.appendOutput(target, text),
      });
    } finally {
      await peer.close();
    }
  } catch (error) {
    test("build and run the test component", () => {
      throw error;
    });
    return;
  }

  const mapFile = `${built.bundle}.map`;
  // The map's sources are relative to `BUILD_DIR` (see `bundleTestFile`).
  const map = existsSync(mapFile)
    ? decodeSourceMap(readFileSync(mapFile, "utf8"), BUILD_DIR)
    : null;

  /**
   * Register a group of results.
   *
   * @param node - The group.
   */
  const register = (node: ReportTree): void => {
    for (const item of node.items) {
      if ("suite" in item) {
        const child = node.suites.get(item.suite);
        if (child !== undefined) {
          describe(item.suite, () => register(child));
        }
        continue;
      }
      const name = item.type === "hook" ? `${item.name} hook` : item.name;
      if (item.state === "skip") {
        test.skip(name);
      } else if (item.state === "todo") {
        test.todo(name);
      } else {
        const error = item.error === undefined ? null : toError(item.error, map, built.bundle);
        test(name, () => {
          if (error !== null) {
            throw error;
          }
        });
      }
    }
  };
  register(groupReports(outcome.reports));

  // The harness itself must finish: a trap or a hang loses the remaining results.
  if (!outcome.finished || outcome.crash !== null) {
    test("the test component ran to completion", () => {
      throw new Error(
        [
          `the run exited with ${String(outcome.code)} before the harness finished`,
          outcome.crash === null ? "" : `harness error: ${outcome.crash}`,
          outcome.stderr === "" ? "" : `stderr:\n${outcome.stderr}`,
          outcome.stdout === "" ? "" : `stdout:\n${outcome.stdout}`,
          `component: ${built.composed}`,
        ]
          .filter((part) => part !== "")
          .join("\n"),
      );
    });
  }
}
