#!/usr/bin/env node
/**
 * Build the WinterTC components (`crates/jco-wintertc-*` at the repository root), each implementing
 * one `jco:wintertc` interface, into `wasm/wintertc-<name>.wasm`, the files users compose with.
 *
 * The crates are built with `cargo build --release --target wasm32-wasip3`, which produces
 * components directly. Besides their `jco:wintertc` export they may only import WASI 0.3
 * interfaces (Rust's standard library imports some), which the host provides.
 *
 * Usage: `node scripts/build-wintertc-components.mjs [name...]` (names such as `encoding`; default:
 * every `crates/jco-wintertc-*` directory). Needs `cargo` on the `PATH`; the repository's
 * `rust-toolchain.toml` selects the Rust toolchain and target. `prepack` runs it, so the published package includes the
 * components. With `wasm-tools` on the `PATH` it also checks each component's imports (CI does);
 * without it, the check is skipped with a warning.
 */

import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = join(PACKAGE_DIR, "..", "..");
const CRATES_DIR = join(REPO_DIR, "crates");
const CRATE_PREFIX = "jco-wintertc-";
const WASM_DIR = join(PACKAGE_DIR, "wasm");
const TARGET = "wasm32-wasip3";

/**
 * Run a command, inheriting stdio, and fail loudly if it fails.
 *
 * @param {string} command - Program to run.
 * @param {string[]} args - Its arguments.
 * @param {string} cwd - Working directory.
 */
function run(command, args, cwd) {
  console.error(`$ ${command} ${args.join(" ")}`);
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

/**
 * List the component names (`encoding`, …) with a crate in `crates/`.
 *
 * @returns {Promise<string[]>} Names, sorted.
 */
async function availableComponents() {
  const entries = await readdir(CRATES_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(CRATE_PREFIX))
    .map((entry) => entry.name.slice(CRATE_PREFIX.length))
    .sort();
}

/**
 * Check that a component imports only WASI 0.3 interfaces, so composing it needs nothing but the
 * host's WASI.
 *
 * @param {string} name - The component name.
 * @param {string} path - The component file.
 */
function checkImports(name, path) {
  let wit;
  try {
    wit = execFileSync("wasm-tools", ["component", "wit", path], { encoding: "utf8" });
  } catch (error) {
    if (error.code === "ENOENT") {
      console.error(`wasm-tools not found; not checking the imports of wintertc-${name}.wasm`);
      return;
    }
    throw error;
  }
  const world = wit.slice(wit.indexOf("world "), wit.indexOf("}", wit.indexOf("world ")));
  const unexpected = world
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) => line.startsWith("import ") && !/^import wasi:[a-z-]+\/[a-z-]+@0\.3\./.test(line),
    );
  if (unexpected.length > 0) {
    throw new Error(`wintertc-${name}.wasm has non-WASI 0.3 imports:\n${unexpected.join("\n")}`);
  }
}

/**
 * Compile the crates and copy each component into `wasm/`.
 *
 * @param {string[]} names - Components to build.
 */
async function buildComponents(names) {
  const packages = names.flatMap((name) => ["-p", `${CRATE_PREFIX}${name}`]);
  run("cargo", ["build", "--release", "--target", TARGET, ...packages], REPO_DIR);

  await mkdir(WASM_DIR, { recursive: true });
  for (const name of names) {
    const built = join(
      REPO_DIR,
      "target",
      TARGET,
      "release",
      `${CRATE_PREFIX}${name}.wasm`.replaceAll("-", "_"),
    );
    const component = join(WASM_DIR, `wintertc-${name}.wasm`);
    await copyFile(built, component);
    checkImports(name, component);
    console.error(`wintertc-${name}.wasm: ${(await stat(component)).size} bytes`);
  }
}

const requested = argv.slice(2).filter((arg) => !arg.startsWith("--"));
await buildComponents(requested.length > 0 ? requested : await availableComponents());
