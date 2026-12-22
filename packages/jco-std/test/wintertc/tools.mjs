/**
 * Finds the external tools and build outputs the component tests need.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The jco-std package directory. */
const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** The repository root. */
const REPO_DIR = join(PACKAGE_DIR, "..", "..");

/** The built Rust components. */
export const WASM_DIR = join(PACKAGE_DIR, "wasm");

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
