import { join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";
import type { Plugin } from "vitest/config";

/** This directory. */
const WINTERTC_TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

/** The driver that builds and runs a test file as a component. */
const DRIVER = join(WINTERTC_TEST_DIR, "component", "driver.ts");

/** The unit tests, which run inside components. Tests elsewhere run in Node. */
const UNIT_TEST_DIR = join(WINTERTC_TEST_DIR, "unit");

/**
 * Replace each unit test file, as vitest loads it, with a module that builds the file into a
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
      if (!normalize(file).startsWith(UNIT_TEST_DIR + sep)) {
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
    include: [
      "test/wintertc/unit/**/*.ts",
      "test/wintertc/host/*.ts",
      "test/wintertc/wpt/index.ts",
      "test/wintertc/wpt/tests/**/*.ts",
    ],
    pool: "forks",
    testTimeout: 1000 * 60,
  },
});
