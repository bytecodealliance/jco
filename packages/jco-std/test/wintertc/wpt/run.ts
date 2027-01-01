/**
 * WPT runner for the WinterTC implementation.
 *
 * Discovers `.any.js` tests in the fetched WPT subset (`scripts/fetch-wpt.mjs`) and runs each area
 * inside its own componentize-qjs component (`component/build.ts`, `component/runner.ts`) under
 * wasmtime. The component installs the WinterTC exports as globals, runs the test files it is
 * given one after another and prints each file's subtest results on stdout; this module starts the
 * components, parses their output and compares it with the expectation files.
 *
 * An area's files are split into shards that run in parallel, each in its own wasmtime process. If
 * a component traps, exits early or stops making progress, the file it was running is recorded as
 * a harness error (or timeout) and the shard continues with its remaining files in a fresh
 * instance.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

import { componentCommand, type AreaComponent } from "./component/build.js";
import { LINE_PREFIX, type RunnerEvent } from "./component/protocol.js";
import {
  HARNESS_STATUS,
  NOT_IMPLEMENTED,
  type AreaExpectations,
  type FileResult,
  type TestFileExpectation,
  type WptArea,
} from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(HERE, "..", "..", "..");

/** Where `scripts/fetch-wpt.mjs` puts the WPT subset. */
export const WPT_ROOT: string = join(HERE, ".cache");

const DEFAULT_TIMEOUT_MS = 20_000;
const LONG_TIMEOUT_MS = 60_000;

/** Global scopes we can stand in for: a plain ECMAScript global with no DOM. */
const SUPPORTED_SCOPES = ["window", "dedicatedworker", "jsshell", "shadowrealm"];

/** Paths that wptserve serves from elsewhere in the repository. */
const SERVER_ALIASES: Readonly<Record<string, string>> = {
  "resources/WebIDLParser.js": "resources/webidl2/lib/webidl2.js",
};

/** A runnable test: one file, or one `?variant` of it. */
export interface WptTest {
  /** Expectation key: path relative to the area root, plus the variant. */
  key: string;
  /** Path relative to the WPT root. */
  path: string;
  /** `?…` variant, or `""`. */
  variant: string;
  /** Scripts to evaluate in order (includes, then the test), relative to the WPT root. */
  scripts: string[];
  title?: string;
  timeoutMs: number;
}

/** Parsed `// META:` lines of a test file. */
interface Meta {
  scripts: string[];
  globals?: string[];
  variants: string[];
  title?: string;
  long: boolean;
}

/**
 * Whether the WPT subset has been fetched.
 *
 * @returns True if the cache directory holds testharness.js.
 */
export function wptAvailable(): boolean {
  return existsSync(join(WPT_ROOT, "resources", "testharness.js"));
}

/**
 * Parse the `// META:` header of a WPT JavaScript test.
 *
 * @param source - The test file contents.
 * @returns The parsed metadata.
 */
export function parseMeta(source: string): Meta {
  const meta: Meta = { scripts: [], variants: [], long: false };
  for (const line of source.split("\n")) {
    const match = /^\/\/\s*META:\s*(\w+)=(.*)$/.exec(line.trim());
    if (!match) {
      // META lines form the file's header; stop at the first line of code.
      if (line.trim() !== "" && !line.trim().startsWith("//")) {
        break;
      }
      continue;
    }
    const key = match[1]!;
    const value = match[2]!.trim();
    if (key === "script") {
      meta.scripts.push(value);
    } else if (key === "global") {
      meta.globals = value.split(",").map((scope) => scope.trim());
    } else if (key === "variant") {
      meta.variants.push(value);
    } else if (key === "title") {
      meta.title = value;
    } else if (key === "timeout") {
      meta.long = value === "long";
    }
  }
  return meta;
}

/**
 * Expand one `global=` token into concrete scopes, the way wptrunner does.
 *
 * @param token - A scope name such as `worker` or `window`.
 * @returns The concrete scopes it stands for.
 */
function expandScope(token: string): string[] {
  if (token === "worker") {
    return ["dedicatedworker", "sharedworker", "serviceworker"];
  }
  if (token === "default") {
    return ["window", "dedicatedworker"];
  }
  return [token];
}

/**
 * Decide whether a test's `global=` list includes a scope we can emulate.
 *
 * @param globals - The `global=` tokens, or undefined for the default (`window,dedicatedworker`).
 * @returns True if the test should run.
 */
export function scopeApplies(globals: string[] | undefined): boolean {
  const tokens = globals ?? ["default"];
  const included = new Set(tokens.filter((t) => !t.startsWith("!")).flatMap(expandScope));
  for (const excluded of tokens
    .filter((t) => t.startsWith("!"))
    .flatMap((t) => expandScope(t.slice(1)))) {
    included.delete(excluded);
  }
  return [...included].some((scope) =>
    SUPPORTED_SCOPES.some((supported) => scope === supported || scope.startsWith(`${supported}-`)),
  );
}

/**
 * Resolve a `META: script=` path to a path relative to the WPT root.
 *
 * @param script - The include as written (absolute from the WPT root, or relative to the test).
 * @param testPath - The test path relative to the WPT root.
 * @returns The include path relative to the WPT root.
 */
function resolveInclude(script: string, testPath: string): string {
  const path = script.startsWith("/")
    ? script.slice(1)
    : relative(WPT_ROOT, resolve(WPT_ROOT, dirname(testPath), script))
        .split(sep)
        .join("/");
  return SERVER_ALIASES[path] ?? path;
}

/**
 * Recursively list `.any.js` files under a directory, skipping helper directories.
 *
 * @param directory - Absolute directory path.
 * @returns Absolute file paths, sorted.
 */
function listAnyJs(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(directory).sort()) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "resources" && entry !== "support" && !entry.startsWith(".")) {
        out.push(...listAnyJs(full));
      }
    } else if (entry.endsWith(".any.js")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Find the runnable tests of an area.
 *
 * @param area - The area.
 * @returns Its tests, one per file and variant, sorted by key.
 */
export function discoverTests(area: WptArea): WptTest[] {
  const roots = (area.include ?? [""]).map((sub) => join(WPT_ROOT, area.root, sub));
  const tests: WptTest[] = [];
  for (const file of roots.flatMap(listAnyJs)) {
    const path = relative(WPT_ROOT, file).split(sep).join("/");
    const base = path.slice(area.root.length + 1);
    if (area.exclude?.some((sub) => base.startsWith(`${sub}/`))) {
      continue;
    }
    const meta = parseMeta(readFileSync(file, "utf8"));
    if (!scopeApplies(meta.globals)) {
      continue;
    }
    const scripts = [...meta.scripts.map((script) => resolveInclude(script, path)), path];
    const timeoutMs = meta.long ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
    for (const variant of meta.variants.length ? meta.variants : [""]) {
      tests.push({ key: base + variant, path, variant, scripts, title: meta.title, timeoutMs });
    }
  }
  return tests.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * The globals a test needs from its area's `requires`: those its scripts mention by name, or all of
 * them if it mentions none (for example when it only uses them through a shared helper).
 *
 * @param area - The test's area.
 * @param test - The test.
 * @returns Global names.
 */
export function requiredGlobals(area: WptArea, test: WptTest): string[] {
  const sources = test.scripts
    .filter((script) => !script.startsWith("resources/"))
    .map((script) => {
      try {
        return readFileSync(join(WPT_ROOT, script), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
  const mentioned = area.requires.filter((name) => new RegExp(`\\b${name}\\b`).test(sources));
  return mentioned.length ? mentioned : area.requires;
}

/** How long a component may take to start and print its first line. */
const STARTUP_TIMEOUT_MS = 30_000;

/**
 * Extra time the driver allows past a file's own timeout before killing the component; the
 * component enforces the timeout itself, so this only catches a component that is stuck.
 */
const WATCHDOG_GRACE_MS = 15_000;

/** How much of a component's stderr is kept for crash messages. */
const STDERR_TAIL_BYTES = 4096;

/** A slice of an area's tests that runs in one sequence of wasmtime processes. */
export interface Shard {
  component: AreaComponent;
  tests: WptTest[];
}

/** What one wasmtime process did. */
interface ProcessOutcome {
  /** Indices it finished. */
  finished: Set<number>;
  /** The index it was running when it ended, if any. */
  running: number | null;
  /** Whether it ended on a `leak` event (and so stopped early on purpose). */
  leaked: boolean;
  /** Why it ended, for a crash message. */
  exit: string;
  /** Whether the watchdog killed it. */
  killed: boolean;
}

/**
 * Split tests into at most `count` shards of similar size.
 *
 * @param tests - The tests, in order.
 * @param count - The number of shards wanted.
 * @returns Non-empty slices, round-robin so that neighbouring (often similar) files spread out.
 */
export function shard<T>(tests: T[], count: number): T[][] {
  const shards: T[][] = Array.from(
    { length: Math.max(1, Math.min(count, tests.length)) },
    () => [],
  );
  tests.forEach((test, index) => shards[index % shards.length]!.push(test));
  return shards.filter((slice) => slice.length > 0);
}

/**
 * Run one wasmtime process over `indices`, reporting results as they arrive.
 *
 * @param component - The area's component.
 * @param indices - Manifest indices to run, in order.
 * @param onResult - Called for each finished file.
 * @returns What the process did.
 */
function runProcess(
  component: AreaComponent,
  indices: number[],
  onResult: (index: number, result: Omit<FileResult, "key">) => void,
): Promise<ProcessOutcome> {
  return new Promise((resolvePromise) => {
    const child = spawn(...componentCommand(component, indices.map(String)), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outcome: ProcessOutcome = {
      finished: new Set(),
      running: null,
      leaked: false,
      exit: "",
      killed: false,
    };
    let stderr = "";
    let pending = "";

    let watchdog: NodeJS.Timeout | undefined;
    const arm = (ms: number): void => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        outcome.killed = true;
        child.kill("SIGKILL");
      }, ms);
    };
    arm(STARTUP_TIMEOUT_MS);

    const handle = (event: RunnerEvent): void => {
      if (event.event === "start") {
        outcome.running = event.index;
        arm(component.manifest[event.index]!.timeoutMs + WATCHDOG_GRACE_MS);
      } else if (event.event === "result") {
        outcome.finished.add(event.index);
        outcome.running = null;
        onResult(event.index, event.result);
      } else if (event.event === "leak") {
        outcome.leaked = true;
        process.stderr.write(
          `WPT ${component.manifest[event.index]!.key} changed the realm in ways that could not ` +
            `be undone; continuing in a fresh instance:\n  ${event.leaks.join("\n  ")}\n`,
        );
      }
      // In Node.js the process outlives the component's `run` for as long as a test's timers are
      // pending, so end it once the component has nothing left to report.
      const done = outcome.leaked || outcome.finished.size === indices.length;
      if (done && component.hosted.length > 0) {
        child.kill();
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.startsWith(LINE_PREFIX)) {
          handle(JSON.parse(line.slice(LINE_PREFIX.length)) as RunnerEvent);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.on("close", (code, signal) => {
      clearTimeout(watchdog);
      const how = signal ? `was killed (${signal})` : `exited with code ${code}`;
      outcome.exit = `component ${how}${stderr.trim() ? `; stderr:\n${stderr.trim()}` : ""}`;
      resolvePromise(outcome);
    });
  });
}

/**
 * Run a shard to completion: start a process over the remaining files, and whenever one ends
 * early, record the file it was running as failed and start another over the rest.
 *
 * @param shardToRun - The shard.
 * @param batchSize - Most files per process (`Infinity` for no limit).
 * @returns The shard's results, by expectation key.
 */
export async function runShard(shardToRun: Shard, batchSize: number): Promise<FileResult[]> {
  const { component, tests } = shardToRun;
  const indexOf = new Map(component.manifest.map((entry, index) => [entry.key, index]));
  let remaining = tests.map((test) => indexOf.get(test.key)!);
  const results: FileResult[] = [];
  const record = (index: number, result: Omit<FileResult, "key">): void => {
    results.push({ key: component.manifest[index]!.key, ...result });
  };

  while (remaining.length > 0) {
    const batch = remaining.slice(0, batchSize);
    const outcome = await runProcess(component, batch, record);
    if (outcome.running !== null) {
      const entry = component.manifest[outcome.running]!;
      record(outcome.running, {
        harness: outcome.killed ? "TIMEOUT" : "ERROR",
        harnessMessage: outcome.killed
          ? `no result ${entry.timeoutMs + WATCHDOG_GRACE_MS} ms after the file started; ${outcome.exit}`
          : `the component ended while running this file: ${outcome.exit}`,
        subtests: [],
      });
      outcome.finished.add(outcome.running);
    }
    if (outcome.finished.size === 0) {
      // The component fails before running anything; every remaining file would fail the same way.
      for (const index of remaining) {
        record(index, {
          harness: "ERROR",
          harnessMessage: `the component did not start: ${outcome.exit}`,
          subtests: [],
        });
      }
      break;
    }
    remaining = remaining.filter((index) => !outcome.finished.has(index));
  }
  return results;
}

/**
 * Names of everything that failed in a result, with {@link HARNESS_STATUS} for a bad harness status.
 *
 * @param result - The result.
 * @returns Failing subtest names, without duplicates, in result order.
 */
export function failingNames(result: FileResult): string[] {
  const names = new Set<string>();
  if (result.harness !== "OK") {
    names.add(HARNESS_STATUS);
  }
  for (const subtest of result.subtests) {
    if (subtest.status !== "PASS") {
      names.add(subtest.name);
    }
  }
  return [...names];
}

/** Differences between a result and its expectation. */
export interface Mismatch {
  unexpectedFailures: string[];
  unexpectedPasses: string[];
}

/**
 * Whether an expected failure covers a failing name.
 *
 * @param expected - The exact name, or the pattern.
 * @param name - A subtest name or {@link HARNESS_STATUS}, which only its exact name covers.
 * @returns True if it does.
 */
function covers(expected: string | RegExp, name: string): boolean {
  if (typeof expected === "string") {
    return expected === name;
  }
  // `search`, unlike `test`, ignores the `lastIndex` of a pattern with the `g` flag.
  return name !== HARNESS_STATUS && name.search(expected) !== -1;
}

/**
 * Compare a result with its expectation.
 *
 * @param result - The result.
 * @param expectation - The expectation.
 * @returns Failures not listed, and listed failures that did not fail: names that passed or no
 *   longer exist, passing subtests that a pattern matches, and patterns that match nothing.
 */
export function compare(result: FileResult, expectation: TestFileExpectation): Mismatch {
  const failing = new Set(failingNames(result));
  const passing = result.subtests.map(({ name }) => name).filter((name) => !failing.has(name));
  const expected = expectation.expectedFailures ?? [];
  const names = new Set(expected.filter((entry) => typeof entry === "string"));
  const patterns = expected.filter((entry) => typeof entry !== "string");

  const unexpectedPasses = new Set([...names].filter((name) => !failing.has(name)));
  for (const pattern of patterns) {
    const passed = passing.filter((name) => covers(pattern, name));
    passed.forEach((name) => unexpectedPasses.add(name));
    if (!passed.length && ![...failing].some((name) => covers(pattern, name))) {
      unexpectedPasses.add(String(pattern));
    }
  }
  return {
    unexpectedFailures: [...failing].filter(
      (name) => !names.has(name) && !patterns.some((pattern) => covers(pattern, name)),
    ),
    unexpectedPasses: [...unexpectedPasses],
  };
}

/**
 * Explain a mismatch for a test failure message.
 *
 * @param result - The result.
 * @param mismatch - The mismatch.
 * @returns A readable multi-line message.
 */
export function describeMismatch(result: FileResult, mismatch: Mismatch): string {
  const lines: string[] = [];
  const messages = new Map(result.subtests.map((subtest) => [subtest.name, subtest]));
  if (mismatch.unexpectedFailures.length) {
    lines.push("Unexpected failures:");
    for (const name of mismatch.unexpectedFailures) {
      const detail =
        name === HARNESS_STATUS
          ? `${result.harness}: ${result.harnessMessage ?? ""}`
          : `${messages.get(name)?.status}: ${messages.get(name)?.message ?? ""}`;
      lines.push(`  - ${JSON.stringify(name)}\n      ${detail.split("\n").join("\n      ")}`);
    }
  }
  if (mismatch.unexpectedPasses.length) {
    lines.push("Unexpected passes (remove from expectedFailures, or narrow its patterns):");
    for (const name of mismatch.unexpectedPasses) {
      lines.push(`  - ${JSON.stringify(name)}`);
    }
  }
  lines.push("Regenerate with WPT_UPDATE=1 if the change is intended.");
  return lines.join("\n");
}

/** Per-file numbers for the JSON summary. */
export interface SummaryEntry {
  harness: FileResult["harness"];
  harnessMessage?: string;
  pass: number;
  fail: number;
  total: number;
  skipped?: boolean;
}

/**
 * Summarize one result.
 *
 * @param result - The result.
 * @returns Pass/fail counts.
 */
export function summarize(result: FileResult): SummaryEntry {
  const pass = result.subtests.filter((subtest) => subtest.status === "PASS").length;
  return {
    harness: result.harness,
    harnessMessage: result.harness === "OK" ? undefined : result.harnessMessage,
    pass,
    fail: result.subtests.length - pass,
    total: result.subtests.length,
  };
}

/**
 * Compute the regenerated expectation for one test. Patterns that still hold are kept, and failures
 * they don't cover are listed by name.
 *
 * @param previous - The current entry, if any.
 * @param result - The result, or undefined if the test was not run.
 * @param implemented - Whether the globals the test requires are all provided.
 * @returns The new entry.
 */
export function regenerate(
  previous: TestFileExpectation | undefined,
  result: FileResult | undefined,
  implemented: boolean,
): TestFileExpectation {
  if (previous?.skipAllTests && previous.comment !== NOT_IMPLEMENTED) {
    return previous;
  }
  if (!implemented || !result) {
    return { comment: NOT_IMPLEMENTED, skipAllTests: true };
  }
  const failures = failingNames(result);
  const comment = previous?.comment === NOT_IMPLEMENTED ? undefined : previous?.comment;
  const entry: TestFileExpectation = {};
  if (comment !== undefined) {
    entry.comment = comment;
  } else if (failures.length) {
    entry.comment = "needs triage";
  }
  if (failures.length) {
    const patterns = (previous?.expectedFailures ?? []).filter(
      (expected) =>
        typeof expected !== "string" &&
        !compare(result, { expectedFailures: [expected] }).unexpectedPasses.length,
    );
    entry.expectedFailures = [
      ...patterns,
      ...failures.filter((name) => !patterns.some((pattern) => covers(pattern, name))),
    ];
  }
  return entry;
}

/**
 * Render an area's expectations as a TypeScript module.
 *
 * @param area - The area.
 * @param expectations - The entries, in key order.
 * @returns The module source.
 */
export function renderExpectations(area: WptArea, expectations: AreaExpectations): string {
  const lines = [
    `// WPT expectations for ${area.root}${area.include ? ` (${area.include.join(", ")})` : ""}.`,
    "// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.",
    'import type { AreaExpectations } from "../types.js";',
    "",
    "export default {",
  ];
  for (const [key, entry] of Object.entries(expectations)) {
    const fields: string[] = [];
    if (entry.comment !== undefined) {
      fields.push(`    comment: ${JSON.stringify(entry.comment)},`);
    }
    if (entry.skipAllTests) {
      fields.push("    skipAllTests: true,");
    }
    if (entry.expectedFailures?.length) {
      fields.push("    expectedFailures: [");
      for (const expected of entry.expectedFailures) {
        fields.push(
          `      ${typeof expected === "string" ? JSON.stringify(expected) : String(expected)},`,
        );
      }
      fields.push("    ],");
    }
    lines.push(
      fields.length
        ? `  ${JSON.stringify(key)}: {\n${fields.join("\n")}\n  },`
        : `  ${JSON.stringify(key)}: {},`,
    );
  }
  lines.push("} satisfies AreaExpectations;", "");
  return lines.join("\n");
}

/**
 * Write an area's regenerated expectations to `expectations/<name>.ts`, formatted with the
 * repository's formatter when it is installed.
 *
 * @param area - The area.
 * @param expectations - The entries.
 * @returns Resolves once written.
 */
export async function writeExpectations(
  area: WptArea,
  expectations: AreaExpectations,
): Promise<void> {
  const file = join(HERE, "expectations", `${area.name}.ts`);
  await writeFile(file, renderExpectations(area, expectations));
  try {
    const requireFromPackage = createRequire(join(PACKAGE_ROOT, "package.json"));
    const oxfmt = join(dirname(requireFromPackage.resolve("oxfmt/package.json")), "bin", "oxfmt");
    execFileSync(process.execPath, [oxfmt, file], { stdio: "ignore" });
  } catch {
    // Unformatted output is still valid; `pnpm run fmt` will tidy it.
  }
}
