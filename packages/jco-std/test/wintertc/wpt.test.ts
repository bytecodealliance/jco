/**
 * Runs the WPT subset against the WinterTC implementation, one componentize-qjs component per
 * area under wasmtime; see `wpt/areas.ts` for the areas, expectation files and environment
 * variables, and `wpt/run.ts` for how the components are run.
 */

import { availableParallelism } from "node:os";
import { writeFile } from "node:fs/promises";

import { afterAll, beforeAll, describe, test } from "vitest";

import { AREAS } from "./wpt/areas.js";
import { buildArea, missingTools, type AreaComponent } from "./wpt/component/build.js";
import {
  compare,
  describeMismatch,
  discoverTests,
  regenerate,
  requiredGlobals,
  runShard,
  shard,
  summarize,
  WPT_ROOT,
  wptAvailable,
  writeExpectations,
  type SummaryEntry,
} from "./wpt/run.js";
import {
  NOT_IMPLEMENTED,
  type AreaExpectations,
  type FileResult,
  type WptArea,
} from "./wpt/types.js";

const UPDATE = Boolean(process.env.WPT_UPDATE);
const UPDATE_FORCE = Boolean(process.env.WPT_UPDATE_FORCE);
const RUN_SKIPPED = Boolean(process.env.WPT_RUN_SKIPPED);
const REPORT = process.env.WPT_REPORT;
const FILTER = process.env.WPT_FILTER;
const AREA_FILTER = process.env.WPT_AREAS?.split(",").map((name) => name.trim());
const JOBS = Number(process.env.WPT_JOBS) || Math.max(2, availableParallelism() - 1);
const BATCH = Number(process.env.WPT_BATCH) || Infinity;
const AREA_TIMEOUT_MS = 1000 * 60 * 30;

/**
 * Run tasks with bounded concurrency.
 *
 * @param items - Inputs.
 * @param limit - Maximum tasks in flight.
 * @param task - The task.
 * @returns Resolves once every task has finished.
 */
async function pool<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      await task(items[next++]!);
    }
  });
  await Promise.all(lanes);
}

/**
 * Decide whether a test runs in this session.
 *
 * @param area - The test's area.
 * @param key - The test's expectation key.
 * @param implemented - Whether the globals the test requires are all provided.
 * @returns True if it should run.
 */
function shouldRun(area: WptArea, key: string, implemented: boolean): boolean {
  const entry = area.expectations[key];
  if (RUN_SKIPPED) {
    return true;
  }
  if (UPDATE) {
    if (!entry) {
      return implemented;
    }
    if (entry.skipAllTests && entry.comment !== NOT_IMPLEMENTED) {
      return false;
    }
    return implemented;
  }
  return !entry?.skipAllTests;
}

const summary: Record<string, Record<string, SummaryEntry>> = {};

/** Regenerated expectation files, written together at the end of an update run. */
const pendingWrites: { area: WptArea; expectations: AreaExpectations }[] = [];

/** Why an update run must not write anything. */
const refusals: string[] = [];

/**
 * Whether an expectation file has any test that runs (is not skipped).
 *
 * @param expectations - The entries.
 * @returns True if at least one entry is not `skipAllTests`.
 */
function hasActiveTests(expectations: AreaExpectations): boolean {
  return Object.values(expectations).some((entry) => !entry.skipAllTests);
}

/** Why WPT can't run here, or `null` if it can. */
const unavailable = !wptAvailable()
  ? "WPT subset not fetched; run `node scripts/fetch-wpt.mjs`"
  : missingTools();

if (unavailable !== null && process.env.WINTERTC_REQUIRE_TOOLS) {
  throw new Error(`WPT can't run (WINTERTC_REQUIRE_TOOLS): ${unavailable}`);
}
if (unavailable !== null) {
  describe("WPT", () => {
    test.skip(unavailable, () => {});
  });
} else {
  const started = Date.now();
  const areas = AREAS.filter((area) => !AREA_FILTER || AREA_FILTER.includes(area.name));

  // Build every area's component up front, in parallel; a failed build is reported per area.
  const built = new Map<string, AreaComponent | Error>();
  await pool(areas, JOBS, async (area) => {
    try {
      built.set(area.name, await buildArea(WPT_ROOT, area, discoverTests(area)));
    } catch (error) {
      built.set(area.name, error instanceof Error ? error : new Error(String(error)));
    }
  });
  const buildErrors = [...built.entries()].filter(([, value]) => value instanceof Error);

  // Regenerating from a broken build would mark everything "not implemented yet" (or failing) and
  // lose triage comments, so an update run stops here without writing anything.
  if (UPDATE && buildErrors.length > 0) {
    throw new Error(
      `WPT_UPDATE refused, nothing written: ${buildErrors
        .map(([name, error]) => `${name}: ${(error as Error).message}`)
        .join("\n")}`,
    );
  }

  /** Per area: the tests it runs, what decides whether they run, and its results once done. */
  const plans = areas.map((area) => {
    const component = built.get(area.name)!;
    const provided = component instanceof Error ? new Set<string>() : component.provided;
    const allTests = discoverTests(area);
    const tests = allTests.filter((wptTest) => !FILTER || wptTest.key.includes(FILTER));
    const implemented = new Map(
      allTests.map((wptTest) => [
        wptTest.key,
        requiredGlobals(area, wptTest).every((name) => provided.has(name)),
      ]),
    );
    const toRun =
      component instanceof Error
        ? []
        : tests.filter((wptTest) => shouldRun(area, wptTest.key, implemented.get(wptTest.key)!));
    return { area, component, provided, allTests, tests, implemented, toRun };
  });

  // Start every area's shards in one pool, largest areas first, so all lanes stay busy; each
  // area's `beforeAll` then waits for its own shards.
  const shards = plans
    .flatMap((plan) =>
      plan.component instanceof Error
        ? []
        : shard(plan.toRun, JOBS).map((tests) => ({
            area: plan.area.name,
            shard: { component: plan.component as AreaComponent, tests },
          })),
    )
    .sort((a, b) => b.shard.tests.length - a.shard.tests.length);
  const areaResults = new Map<string, FileResult[]>(plans.map((plan) => [plan.area.name, []]));
  const allDone = pool(shards, JOBS, async ({ area, shard: work }) => {
    areaResults.get(area)!.push(...(await runShard(work, BATCH)));
  });

  for (const { area, component, provided, allTests, tests, implemented, toRun } of plans) {
    const results = new Map<string, FileResult>();

    describe(`WPT ${area.name}`, () => {
      // The whole run started above; each `test` then checks one result.
      beforeAll(async () => {
        await allDone;
        for (const result of areaResults.get(area.name)!) {
          results.set(result.key, result);
        }
      }, AREA_TIMEOUT_MS);

      afterAll(async () => {
        if (REPORT) {
          const entries: Record<string, SummaryEntry> = {};
          for (const wptTest of tests) {
            const result = results.get(wptTest.key);
            entries[wptTest.key] = result
              ? summarize(result)
              : { harness: "OK", pass: 0, fail: 0, total: 0, skipped: true };
          }
          summary[area.name] = entries;
        }
        if (UPDATE) {
          // A filtered run only rewrites the entries it ran; the rest are kept as they were.
          const regenerated: AreaExpectations = {};
          for (const wptTest of allTests) {
            const previous = area.expectations[wptTest.key];
            const ran = tests.includes(wptTest);
            regenerated[wptTest.key] = ran
              ? regenerate(previous, results.get(wptTest.key), implemented.get(wptTest.key)!)
              : (previous ?? { comment: NOT_IMPLEMENTED, skipAllTests: true });
          }
          if (hasActiveTests(area.expectations) && !hasActiveTests(regenerated) && !UPDATE_FORCE) {
            refusals.push(
              `${area.name}: every test would become "${NOT_IMPLEMENTED}" (missing globals: ` +
                `${area.requires.filter((name) => !provided.has(name)).join(", ") || "none"})`,
            );
          }
          pendingWrites.push({ area, expectations: regenerated });
        }
      });

      if (component instanceof Error) {
        if (process.env.WINTERTC_REQUIRE_TOOLS) {
          test(`component builds`, () => {
            throw component;
          });
        } else {
          test.skip(`component failed to build: ${component.message}`, () => {});
        }
      }

      test("expectation file lists exactly the discovered tests", () => {
        if (UPDATE) {
          return;
        }
        const discovered = new Set(allTests.map((wptTest) => wptTest.key));
        const listed = Object.keys(area.expectations);
        const missing = [...discovered].filter((key) => !(key in area.expectations));
        const stale = listed.filter((key) => !discovered.has(key));
        if (missing.length || stale.length) {
          throw new Error(
            `expectations/${area.name}.ts is out of date (run with WPT_UPDATE=1).\n` +
              `Missing: ${JSON.stringify(missing)}\nStale: ${JSON.stringify(stale)}`,
          );
        }
      });

      for (const wptTest of tests) {
        const entry = area.expectations[wptTest.key];
        if (!toRun.includes(wptTest)) {
          test.skip(wptTest.key, () => {});
          continue;
        }
        test(wptTest.key, () => {
          if (UPDATE || entry?.skipAllTests) {
            return;
          }
          if (!entry) {
            throw new Error(
              `${wptTest.key} is not listed in expectations/${area.name}.ts; run with WPT_UPDATE=1`,
            );
          }
          const result = results.get(wptTest.key)!;
          const mismatch = compare(result, entry);
          if (mismatch.unexpectedFailures.length || mismatch.unexpectedPasses.length) {
            throw new Error(describeMismatch(result, mismatch));
          }
        });
      }
    });
  }

  afterAll(async () => {
    if (UPDATE) {
      if (refusals.length) {
        throw new Error(
          "WPT_UPDATE refused, nothing written (set WPT_UPDATE_FORCE=1 if intended):\n" +
            refusals.join("\n"),
        );
      }
      for (const { area, expectations } of pendingWrites) {
        await writeExpectations(area, expectations);
      }
    }
    console.log(`WPT: ${areas.length} areas in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (!REPORT) {
      return;
    }
    const json = JSON.stringify(summary, null, 2);
    if (REPORT === "-" || REPORT === "1") {
      console.log(json);
    } else {
      await writeFile(REPORT, json + "\n");
    }
  });
}
