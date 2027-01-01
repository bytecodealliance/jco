/**
 * `jco run` gives a component `jco:wintertc/crypto` without being told where to find it: the
 * interface is in jco's default map (`packages/jco/src/cmd/node-capability-map.ts`), which names
 * this package's Node.js host (`@bytecodealliance/jco-std/wintertc/host/node/crypto`).
 *
 * The other tests map the interface to the host's source themselves, so that they run with any
 * jco. This one needs the workspace's jco and this package built (`pnpm run build:ts`), since the
 * map names the built host; without them it is skipped, or fails under `WINTERTC_REQUIRE_TOOLS`.
 *
 * `jco run` resolves the name in the jco-std that jco itself depends on, which is a published
 * release and may be older than the host. So the run gets a directory in which the name is
 * already this package: what it will find once jco depends on a release that has the host.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "vitest";

import { buildTestComponent, runTestComponent, skipReason } from "../component/driver.js";
import { PACKAGE_DIR, findJco, workspaceJco } from "../tools.mjs";

/** The component: a unit test file that uses `crypto.subtle`. */
const FIXTURE = fileURLToPath(new URL("./fixtures/web-crypto.ts", import.meta.url));

/** The module the default map resolves to. */
const BUILT_HOST = join(PACKAGE_DIR as string, "dist", "wintertc", "host", "node", "crypto.js");

/**
 * Why the test can't run here, or `null` if it can.
 *
 * @returns The reason.
 */
function missing(): string | null {
  if (skipReason() !== null) {
    return skipReason();
  }
  if (workspaceJco() === null || findJco() !== workspaceJco()) {
    return "the workspace's jco is not built, or JCO_BIN names another";
  }
  return existsSync(BUILT_HOST) ? null : "jco-std is not built (pnpm run build:ts)";
}

const reason = missing();
if (reason !== null && process.env.WINTERTC_REQUIRE_TOOLS) {
  throw new Error(`the default map can't be tested (WINTERTC_REQUIRE_TOOLS): ${reason}`);
}

test.skipIf(reason !== null)(
  `jco run provides jco:wintertc/crypto by default${reason === null ? "" : ` (skipped: ${reason})`}`,
  async () => {
    const built = await buildTestComponent(FIXTURE);
    expect(built.hosted).toEqual(["crypto"]);
    const jcoDir = await mkdtemp(join(tmpdir(), "wintertc-default-map-"));
    let outcome;
    try {
      const scope = join(jcoDir, "node_modules", "@bytecodealliance");
      await mkdir(scope, { recursive: true });
      await symlink(PACKAGE_DIR as string, join(scope, "jco-std"), "dir");
      outcome = await runTestComponent(built, { defaultHostMap: true, jcoDir });
    } finally {
      await rm(jcoDir, { recursive: true, force: true });
    }
    expect(outcome.stderr).toBe("");
    expect(outcome.finished).toBe(true);
    expect(outcome.reports.map((report) => [report.name, report.state])).toEqual([
      ["digest", "pass"],
      ["keys are generated, used and exported", "pass"],
      ["a derived key encrypts", "pass"],
    ]);
  },
);
