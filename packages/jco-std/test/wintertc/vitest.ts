import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";
import type { Plugin } from "vitest/config";

/** This directory. */
const WINTERTC_TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

/** The driver that builds and runs a test file as a component. */
const DRIVER = join(WINTERTC_TEST_DIR, "component", "driver.ts");

/** Test files under this directory that run in Node: they drive components themselves. */
const NODE_TEST_FILES = new Set(["e2e-qjs.test.ts", "wpt.test.ts"]);

/**
 * Whether a test file runs inside a component rather than in Node: the unit test files directly in
 * this directory, and those in `component/`.
 *
 * @param file - Absolute path of the test file.
 * @returns Whether it is a component test.
 */
function isComponentTestFile(file: string): boolean {
  if (!file.endsWith(".test.ts")) {
    return false;
  }
  const dir = dirname(file);
  if (dir === join(WINTERTC_TEST_DIR, "component")) {
    return true;
  }
  return dir === WINTERTC_TEST_DIR.replace(/\/$/, "") && !NODE_TEST_FILES.has(basename(file));
}

/**
 * Replace each component test file, as vitest loads it, with a module that builds the file into a
 * component, runs it under wasmtime and registers one vitest test per result (see
 * `component/driver.ts`). Failures then point at the test file's own tests.
 *
 * @returns The plugin.
 */
function componentTests(): Plugin {
  return {
    name: "wintertc-component-tests",
    enforce: "pre",
    load(id) {
      const file = id.split("?")[0] ?? id;
      if (!isComponentTestFile(file)) {
        return null;
      }
      return [
        `import { registerComponentTests } from ${JSON.stringify(DRIVER)};`,
        `await registerComponentTests(${JSON.stringify(file)});`,
      ].join("\n");
    },
  };
}

export default defineConfig({
  plugins: [componentTests()],
  test: {
    include: ["test/wintertc/**/*.test.ts"],
    pool: "forks",
    testTimeout: 1000 * 60,
  },
});
