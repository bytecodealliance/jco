/**
 * Finds the external tools and build outputs the component tests need.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The jco-std package directory. */
export const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** The repository root. */
const REPO_DIR = join(PACKAGE_DIR, "..", "..");

/** The built Rust components. */
export const WASM_DIR = join(PACKAGE_DIR, "wasm");

/**
 * The jco CLI built from this repository.
 *
 * @returns {string | null} Path to `jco.js`, or `null` if it isn't built.
 */
export function workspaceJco() {
  const workspace = join(REPO_DIR, "packages", "jco", "dist", "jco.js");
  return existsSync(workspace) ? workspace : null;
}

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
  const workspace = workspaceJco();
  if (workspace !== null) {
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
 * The `jco:wintertc` interfaces that a host provides, rather than a Rust component, with jco-std's
 * Node.js implementations of them.
 *
 * @type {Record<string, string>}
 */
export const HOST_MODULES = {
  crypto: join(PACKAGE_DIR, "src", "wintertc", "host", "node", "crypto.ts"),
};

/**
 * The command that runs a component in Node.js with `jco run`, with jco-std's implementations of
 * the `jco:wintertc` interfaces it needs from its host. `jco run` gives the component this
 * process's environment.
 *
 * @param {string} component - The component file.
 * @param {string[]} hosted - The interfaces (keys of `HOST_MODULES`) to map to those
 *   implementations; jco's default map has to provide any other.
 * @param {string[]} [args] - Arguments for the component.
 * @param {string} [dir] - Where `jco run` keeps what it transpiles the component to, so that
 *   `nodeHostRerunCommand` can run it again; by default a temporary directory it removes.
 * @returns {[string, string[]]} The program and its arguments.
 */
export function nodeHostCommand(component, hosted, args = [], dir = undefined) {
  const maps = hosted.map((name) => `jco:wintertc/${name}@0.1.0=${HOST_MODULES[name]}`);
  const keep = dir === undefined ? [] : ["--jco-dir", dir];
  const mapped = maps.length === 0 ? [] : ["--jco-map", ...maps];
  return [process.execPath, [findJco(), "run", component, ...args, ...keep, ...mapped]];
}

/**
 * The command that runs a component again from the directory `nodeHostCommand` had `jco run` keep,
 * without transpiling it again.
 *
 * @param {string} dir - The directory.
 * @param {string[]} [args] - Arguments for the component.
 * @returns {[string, string[]]} The program and its arguments.
 */
export function nodeHostRerunCommand(dir, args = []) {
  // The entry module `jco run` writes next to the transpiled component.
  return [process.execPath, [join(dir, "_run.js"), ...args]];
}
