#!/usr/bin/env node
/**
 * Build the componentize-qjs end-to-end fixtures into WASI 0.3 components.
 *
 * For each fixture (`basic`, `composed`, `fail`, `http`):
 *
 * 1. bundle `<fixture>/app.ts` and the jco-std sources it imports into one ES module with
 *    Rolldown, keeping `wasi:*` and `jco:*` imports external and dropping external imports whose
 *    bindings are unused;
 * 2. `jco componentize --backend quickjs` it against the fixture's world in `wit/world.wit`, with
 *    the `wasi:*@0.3.0` WIT from `packages/jco` and the `jco:wintertc` WIT from `wit/wintertc-0.1.0`;
 * 3. `wac plug` the Rust components (`wasm/wintertc-*.wasm`) for every `jco:wintertc` interface
 *    the component imports.
 *
 * Output goes to `.build/` next to this file (gitignored). Usage:
 * `node test/wintertc/e2e-qjs/build.mjs [fixture...]`, then for example
 * `wasmtime run -S p3=y -W component-model-async=y test/wintertc/e2e-qjs/.build/basic.composed.wasm`.
 */

import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { argv } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rolldown } from "rolldown";

/** This directory. */
export const E2E_DIR = fileURLToPath(new URL(".", import.meta.url));

/** The jco-std package directory. */
export const PACKAGE_DIR = join(E2E_DIR, "..", "..", "..");

/** Where built fixtures go. */
export const BUILD_DIR = join(E2E_DIR, ".build");

/** The built Rust components. */
export const WASM_DIR = join(PACKAGE_DIR, "wasm");

/** The repository root. */
const REPO_DIR = join(PACKAGE_DIR, "..", "..");

/** WASI 0.3.0 WIT shipped with jco. */
const WASI_WIT_DIR = join(REPO_DIR, "packages", "jco", "lib", "wit", "builtin", "0.3.0");

/** Fixture name to WIT world. */
export const FIXTURES = { basic: "basic", composed: "composed", fail: "basic", http: "service" };

/**
 * Find a jco CLI that has the componentize-qjs backend: `$JCO_BIN`, the workspace build, or the
 * newest jco 1.42+ installed in the workspace's pnpm store.
 *
 * @returns {string | null} Path to `jco.js`, or `null` if none is available.
 */
export function findJco() {
  if (process.env.JCO_BIN) {
    return process.env.JCO_BIN;
  }
  const workspace = join(REPO_DIR, "packages", "jco", "dist", "jco.js");
  if (existsSync(workspace)) {
    return workspace;
  }
  const store = join(REPO_DIR, "node_modules", ".pnpm");
  if (!existsSync(store)) {
    return null;
  }
  const versions = execFileSync("ls", [store], { encoding: "utf8" })
    .split("\n")
    .map((name) => /^@bytecodealliance\+jco@(\d+)\.(\d+)\.(\d+)$/.exec(name))
    .filter((match) => match !== null && (Number(match[1]) > 1 || Number(match[2]) >= 42))
    .sort(
      (a, b) =>
        Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]),
    );
  if (versions.length === 0) {
    return null;
  }
  const jco = join(
    store,
    versions[0][0],
    "node_modules",
    "@bytecodealliance",
    "jco",
    "dist",
    "jco.js",
  );
  return existsSync(jco) ? jco : null;
}

/**
 * Whether a command is on the `PATH`.
 *
 * @param {string} command - The command.
 * @returns {boolean} Whether `command --version` runs.
 */
export function hasCommand(command) {
  try {
    execFileSync(command, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a command and fail with its output if it fails.
 *
 * @param {string} command - Program to run.
 * @param {string[]} args - Its arguments.
 * @returns {string} Its stdout.
 */
function run(command, args) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`,
    );
  }
}

/**
 * Bundle a fixture's entry and its imports into one ES module.
 *
 * @param {string} entry - The entry file.
 * @param {string} out - The bundle to write.
 * @returns {Promise<string[]>} The external imports left in the bundle.
 */
async function bundle(entry, out) {
  const build = await rolldown({
    input: entry,
    platform: "neutral",
    external: (id) => /^(wasi|jco):/.test(id),
    // The sources import `.ts` files by their `.js` names.
    resolve: { extensionAlias: { ".js": [".ts", ".js"] } },
    // An external import whose bindings are all unused (for example a Rust component behind an
    // API the fixture never calls) is dropped, so the component doesn't import it.
    treeshake: { moduleSideEffects: (_id, external) => !external },
  });
  try {
    const { output } = await build.write({ file: out, format: "esm" });
    return [...output[0].imports];
  } finally {
    await build.close();
  }
}

/**
 * Write the WIT package for the fixtures: `world.wit` plus its dependencies.
 *
 * @param {string} dir - Destination directory.
 * @returns {Promise<void>}
 */
async function writeWit(dir) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, "deps"), { recursive: true });
  await cp(join(E2E_DIR, "wit", "world.wit"), join(dir, "world.wit"));
  for (const name of await readdir(WASI_WIT_DIR)) {
    await cp(join(WASI_WIT_DIR, name), join(dir, "deps", name), { recursive: true });
  }
  await cp(join(PACKAGE_DIR, "wit", "wintertc-0.1.0"), join(dir, "deps", "jco-wintertc"), {
    recursive: true,
  });
}

/**
 * The `jco:wintertc` interfaces a component imports.
 *
 * @param {string} component - The component file.
 * @returns {string[]} Interface names, such as `url`.
 */
function wintertcImports(component) {
  const wit = run("wasm-tools", ["component", "wit", component]);
  const names = new Set();
  for (const match of wit.matchAll(/import jco:wintertc\/([a-z-]+)@0\.1\.0;/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

/**
 * Build one fixture.
 *
 * @param {keyof typeof FIXTURES} fixture - The fixture.
 * @param {string} jco - Path to `jco.js`.
 * @returns {Promise<{ component: string, composed: string, bundleImports: string[], plugged: string[] }>}
 *   The unplugged and plugged component paths, the bundle's external imports, and the components
 *   plugged in.
 */
export async function buildFixture(fixture, jco) {
  await mkdir(BUILD_DIR, { recursive: true });
  const wit = join(BUILD_DIR, "wit");
  if (!existsSync(join(wit, "world.wit"))) {
    await writeWit(wit);
  }

  const bundled = join(BUILD_DIR, `${fixture}.js`);
  const bundleImports = await bundle(join(E2E_DIR, fixture, "app.ts"), bundled);

  const component = join(BUILD_DIR, `${fixture}.wasm`);
  run(process.execPath, [
    jco,
    "componentize",
    bundled,
    "--backend",
    "quickjs",
    "-w",
    wit,
    "-n",
    FIXTURES[fixture],
    "-o",
    component,
  ]);

  const plugged = wintertcImports(component);
  const composed = join(BUILD_DIR, `${fixture}.composed.wasm`);
  const plugs = plugged.flatMap((name) => ["--plug", join(WASM_DIR, `wintertc-${name}.wasm`)]);
  run("wac", ["plug", component, ...plugs, "-o", composed]);
  return { component, composed, bundleImports, plugged };
}

/**
 * Rebuild the WIT directory, so changes to `world.wit` or its dependencies are picked up.
 *
 * @returns {Promise<void>}
 */
export async function prepareWit() {
  await writeWit(join(BUILD_DIR, "wit"));
}

if (import.meta.url === pathToFileURL(argv[1] ?? "").href) {
  const jco = findJco();
  if (jco === null) {
    throw new Error("no jco 1.42+ found; set JCO_BIN to jco.js");
  }
  await prepareWit();
  const requested = argv.slice(2);
  for (const fixture of requested.length > 0 ? requested : Object.keys(FIXTURES)) {
    const result = await buildFixture(fixture, jco);
    console.error(
      `${fixture}: ${result.composed} (plugged: ${result.plugged.join(", ") || "none"})`,
    );
  }
}
