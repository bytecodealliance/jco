/**
 * The part of vitest's API that the WinterTC unit tests use, for running them inside a component.
 * Test files import it as `vitest` (the driver aliases the module when bundling).
 *
 * Registration works as in vitest, except that `describe` bodies run when the tests run (in the
 * `wasi:cli/run` export call), not when the module is evaluated: componentize-qjs evaluates the
 * module at build time and snapshots the result, so code that calls imports must not run then.
 *
 * `runTests` runs every registered test in order, each hook and test with a time limit, and calls
 * `report` once per test (and once per failing hook or `describe` body).
 */
import { AssertionError, expect } from "./expect.js";
import { format } from "./format.js";
import { monotonicMs, sleep } from "./host.js";

export { expect };

/** Default time limit for a test or hook, in milliseconds. */
const DEFAULT_TIMEOUT = 10_000;

/** A test body or hook. */
type TestFunction = (context: TestContext) => unknown;

/** A hook; `beforeAll` and `beforeEach` may return a cleanup function. */
type HookFunction = () => unknown;

/** What a test body receives. */
export interface TestContext {
  /** The `expect` function. */
  expect: typeof expect;
  /** Skip the test from inside it. */
  skip(note?: string): never;
}

/** How a test or suite was registered. */
type Mode = "run" | "skip" | "only" | "todo";

/** A registered test. */
interface TestEntry {
  readonly kind: "test";
  readonly name: string;
  readonly fn: TestFunction | undefined;
  readonly mode: Mode;
  readonly timeout: number;
}

/** A registered `describe` block. */
interface SuiteEntry {
  readonly kind: "suite";
  readonly name: string;
  /** The body, run when tests are collected; `undefined` for the root. */
  readonly fn: (() => unknown) | undefined;
  readonly mode: Mode;
  readonly children: (TestEntry | SuiteEntry)[];
  readonly beforeAll: { fn: HookFunction; timeout: number }[];
  readonly afterAll: { fn: HookFunction; timeout: number }[];
  readonly beforeEach: { fn: HookFunction; timeout: number }[];
  readonly afterEach: { fn: HookFunction; timeout: number }[];
}

/** One result, as reported to the driver. */
export interface TestReport {
  /** `test` for a test; `hook` for a failed hook or `describe` body outside a test. */
  readonly type: "test" | "hook";
  /** Names of the enclosing `describe` blocks, outermost first. */
  readonly path: string[];
  readonly name: string;
  readonly state: "pass" | "fail" | "skip" | "todo";
  /** Milliseconds spent in the test and its `beforeEach`/`afterEach` hooks. */
  readonly duration: number;
  readonly error?: ReportedError;
}

/** A failure, serialized for the driver. */
export interface ReportedError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  /** Printed value under test, for a diff. */
  readonly actual?: string;
  /** Printed expected value, for a diff. */
  readonly expected?: string;
}

/**
 * Create an empty suite.
 *
 * @param name - The `describe` name.
 * @param fn - Its body.
 * @param mode - How it was registered.
 * @returns The suite.
 */
function createSuite(name: string, fn: (() => unknown) | undefined, mode: Mode): SuiteEntry {
  return {
    kind: "suite",
    name,
    fn,
    mode,
    children: [],
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
  };
}

/** The file's top-level suite. */
const root: SuiteEntry = createSuite("", undefined, "run");

/** The suite that registrations go to. */
let current: SuiteEntry = root;

/** Thrown by `context.skip()`. */
class SkipSignal extends Error {}

/**
 * Read a timeout argument: a number, or an options object with `timeout`.
 *
 * @param options - The argument.
 * @returns The timeout in milliseconds.
 */
function timeoutOf(options: unknown): number {
  if (typeof options === "number") {
    return options;
  }
  if (
    typeof options === "object" &&
    options !== null &&
    typeof (options as { timeout?: unknown }).timeout === "number"
  ) {
    return (options as { timeout: number }).timeout;
  }
  return DEFAULT_TIMEOUT;
}

/**
 * Format a `.each` name: printf-style placeholders take the case's arguments in order, and
 * `$name` takes a property of an object case.
 *
 * @param template - The name template.
 * @param args - The case's arguments.
 * @param index - The case's index, for `%#`.
 * @returns The name.
 */
function formatName(template: string, args: unknown[], index: number): string {
  let next = 0;
  let name = template.replace(/%[sdifjoOp#%]/g, (placeholder) => {
    if (placeholder === "%%") {
      return "%";
    }
    if (placeholder === "%#") {
      return String(index);
    }
    const value = args[next++];
    switch (placeholder) {
      case "%s":
        return typeof value === "string" ? value : format(value);
      case "%d":
      case "%i":
        return String(placeholder === "%i" ? Math.trunc(Number(value)) : Number(value));
      case "%f":
        return String(Number(value));
      case "%j":
        return JSON.stringify(value);
      default:
        return format(value);
    }
  });
  const [first] = args;
  if (args.length === 1 && typeof first === "object" && first !== null) {
    name = name.replace(/\$([\w.]+)/g, (match, key: string) => {
      const value = key
        .split(".")
        .reduce<unknown>(
          (object, step) => (object as Record<string, unknown> | null)?.[step],
          first,
        );
      return value === undefined && !(key in first)
        ? match
        : typeof value === "string"
          ? value
          : format(value);
    });
  }
  return name;
}

/**
 * The arguments a `.each` case passes: an array case is spread, anything else is passed as is.
 *
 * @param item - The case.
 * @returns The arguments.
 */
function eachArgs(item: unknown): unknown[] {
  return Array.isArray(item) ? item : [item];
}

/** Registers tests, with the `.skip`/`.only`/`.todo`/`.skipIf`/`.runIf`/`.each` variants. */
export interface TestApi {
  (name: string, fn?: TestFunction, options?: number | { timeout?: number }): void;
  skip(name: string, fn?: TestFunction, options?: number | { timeout?: number }): void;
  only(name: string, fn?: TestFunction, options?: number | { timeout?: number }): void;
  todo(name: string): void;
  skipIf(condition: unknown): TestApi;
  runIf(condition: unknown): TestApi;
  each(
    cases: readonly unknown[],
  ): (
    name: string,
    fn: (...args: never[]) => unknown,
    options?: number | { timeout?: number },
  ) => void;
}

/** Registers `describe` blocks, with the same variants as `test`. */
export interface DescribeApi {
  (name: string, fn: () => unknown): void;
  skip(name: string, fn: () => unknown): void;
  only(name: string, fn: () => unknown): void;
  todo(name: string): void;
  skipIf(condition: unknown): DescribeApi;
  runIf(condition: unknown): DescribeApi;
  each(cases: readonly unknown[]): (name: string, fn: (...args: never[]) => unknown) => void;
}

/**
 * Build `test` (or `it`) for a default mode.
 *
 * @param mode - The mode of tests registered through it.
 * @returns The API.
 */
function createTestApi(mode: Mode): TestApi {
  const add = (
    entryMode: Mode,
    name: string,
    fn: TestFunction | undefined,
    options: unknown,
  ): void => {
    current.children.push({
      kind: "test",
      name,
      fn,
      mode: fn === undefined ? "todo" : entryMode,
      timeout: timeoutOf(options),
    });
  };
  return Object.assign(
    (name: string, fn?: TestFunction, options?: number | { timeout?: number }) =>
      add(mode, name, fn, options),
    {
      skip: (name: string, fn?: TestFunction, options?: number | { timeout?: number }) =>
        add("skip", name, fn, options),
      only: (name: string, fn?: TestFunction, options?: number | { timeout?: number }) =>
        add("only", name, fn, options),
      todo: (name: string) => add("todo", name, undefined, undefined),
      skipIf: (condition: unknown) => createTestApi(condition ? "skip" : mode),
      runIf: (condition: unknown) => createTestApi(condition ? mode : "skip"),
      each:
        (cases: readonly unknown[]) =>
        (
          name: string,
          fn: (...args: never[]) => unknown,
          options?: number | { timeout?: number },
        ): void => {
          cases.forEach((item, index) => {
            const args = eachArgs(item);
            add(
              mode,
              formatName(name, args, index),
              () => (fn as (...values: unknown[]) => unknown)(...args),
              options,
            );
          });
        },
    },
  );
}

/**
 * Build `describe` for a default mode.
 *
 * @param mode - The mode of suites registered through it.
 * @returns The API.
 */
function createDescribeApi(mode: Mode): DescribeApi {
  const add = (entryMode: Mode, name: string, fn: (() => unknown) | undefined): void => {
    current.children.push(createSuite(name, fn, fn === undefined ? "todo" : entryMode));
  };
  return Object.assign((name: string, fn: () => unknown) => add(mode, name, fn), {
    skip: (name: string, fn: () => unknown) => add("skip", name, fn),
    only: (name: string, fn: () => unknown) => add("only", name, fn),
    todo: (name: string) => add("todo", name, undefined),
    skipIf: (condition: unknown) => createDescribeApi(condition ? "skip" : mode),
    runIf: (condition: unknown) => createDescribeApi(condition ? mode : "skip"),
    each:
      (cases: readonly unknown[]) =>
      (name: string, fn: (...args: never[]) => unknown): void => {
        cases.forEach((item, index) => {
          const args = eachArgs(item);
          add(mode, formatName(name, args, index), () =>
            (fn as (...values: unknown[]) => unknown)(...args),
          );
        });
      },
  });
}

/** vitest's `test`. */
export const test: TestApi = createTestApi("run");

/** vitest's `it`. */
export const it: TestApi = test;

/** vitest's `describe`. */
export const describe: DescribeApi = createDescribeApi("run");

/**
 * vitest's `beforeAll`.
 *
 * @param fn - The hook; may return a cleanup function, run after the suite.
 * @param timeout - Time limit in milliseconds.
 */
export function beforeAll(fn: HookFunction, timeout?: number): void {
  current.beforeAll.push({ fn, timeout: timeout ?? DEFAULT_TIMEOUT });
}

/**
 * vitest's `afterAll`.
 *
 * @param fn - The hook.
 * @param timeout - Time limit in milliseconds.
 */
export function afterAll(fn: HookFunction, timeout?: number): void {
  current.afterAll.push({ fn, timeout: timeout ?? DEFAULT_TIMEOUT });
}

/**
 * vitest's `beforeEach`.
 *
 * @param fn - The hook; may return a cleanup function, run after the test.
 * @param timeout - Time limit in milliseconds.
 */
export function beforeEach(fn: HookFunction, timeout?: number): void {
  current.beforeEach.push({ fn, timeout: timeout ?? DEFAULT_TIMEOUT });
}

/**
 * vitest's `afterEach`.
 *
 * @param fn - The hook.
 * @param timeout - Time limit in milliseconds.
 */
export function afterEach(fn: HookFunction, timeout?: number): void {
  current.afterEach.push({ fn, timeout: timeout ?? DEFAULT_TIMEOUT });
}

/**
 * Serialize a thrown value.
 *
 * @param error - The thrown value.
 * @returns Its report.
 */
function serializeError(error: unknown): ReportedError {
  if (error instanceof Error) {
    const extra =
      error instanceof AssertionError ? { actual: error.actual, expected: error.expected } : {};
    let message = error.message;
    if (error.cause !== undefined) {
      message += `\ncause: ${error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : format(error.cause)}`;
    }
    return { name: error.name, message, stack: error.stack, ...extra };
  }
  return { name: "Error", message: `thrown: ${format(error)}` };
}

/**
 * Run a function with a time limit.
 *
 * @param fn - The function.
 * @param timeout - The limit in milliseconds.
 * @param label - What is running, for the error message.
 * @returns What the function returned.
 */
async function withTimeout<T>(
  fn: () => T | Promise<T>,
  timeout: number,
  label: string,
): Promise<T> {
  const timer = sleep(timeout);
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      timer.done.then((): never => {
        throw new Error(`${label} timed out in ${timeout}ms`);
      }),
    ]);
  } finally {
    timer.cancel();
  }
}

/**
 * Run a suite's `describe` body and those of the suites it registers.
 *
 * @param suite - The suite.
 * @param path - Names of the enclosing suites.
 * @param report - Receives collection failures.
 * @returns A promise that settles once collected.
 */
async function collect(
  suite: SuiteEntry,
  path: string[],
  report: (result: TestReport) => void,
): Promise<void> {
  for (const child of suite.children) {
    if (child.kind !== "suite" || child.fn === undefined) {
      continue;
    }
    const previous = current;
    current = child;
    try {
      await child.fn();
    } catch (error) {
      report({
        type: "hook",
        path: [...path, child.name],
        name: "describe",
        state: "fail",
        duration: 0,
        error: serializeError(error),
      });
    } finally {
      current = previous;
    }
    await collect(child, [...path, child.name], report);
  }
}

/**
 * Whether a suite contains a `.only` test or suite.
 *
 * @param suite - The suite.
 * @returns Whether it does.
 */
function containsOnly(suite: SuiteEntry): boolean {
  return suite.children.some(
    (child) => child.mode === "only" || (child.kind === "suite" && containsOnly(child)),
  );
}

/** Runs the collected tests. */
class Runner {
  readonly #report: (result: TestReport) => void;
  /** Whether the file uses `.only`, so unmarked tests are skipped; set after collection. */
  onlyMode: boolean = false;
  failed: number = 0;

  /**
   * @param report - Receives each result.
   */
  constructor(report: (result: TestReport) => void) {
    this.#report = report;
  }

  /**
   * Report a result, counting failures.
   *
   * @param result - The result.
   */
  report(result: TestReport): void {
    if (result.state === "fail") {
      this.failed++;
    }
    this.#report(result);
  }

  /**
   * Report every test in a suite with the same state, without running anything.
   *
   * @param suite - The suite.
   * @param path - Its path, including its own name.
   * @param state - The state.
   * @param error - The error, for failures.
   */
  reportAll(
    suite: SuiteEntry,
    path: string[],
    state: "skip" | "fail",
    error?: ReportedError,
  ): void {
    for (const child of suite.children) {
      if (child.kind === "suite") {
        this.reportAll(child, [...path, child.name], state, error);
      } else {
        this.report({
          type: "test",
          path,
          name: child.name,
          state: child.mode === "todo" ? "todo" : state,
          duration: 0,
          error,
        });
      }
    }
  }

  /**
   * Whether a test or suite runs, given whether an enclosing suite is `.only`.
   *
   * @param entry - The test or suite.
   * @param underOnly - Whether an enclosing suite is `.only`.
   * @returns Whether it runs.
   */
  #selected(entry: TestEntry | SuiteEntry, underOnly: boolean): boolean {
    if (entry.mode === "skip" || entry.mode === "todo") {
      return false;
    }
    if (!this.onlyMode || underOnly || entry.mode === "only") {
      return true;
    }
    return entry.kind === "suite" && containsOnly(entry);
  }

  /**
   * Run a suite: its `beforeAll` hooks, its children, then its `afterAll` hooks.
   *
   * @param suite - The suite.
   * @param path - Its path, including its own name (empty for the root).
   * @param chain - The suites from the root to this one, for `beforeEach`/`afterEach`.
   * @param underOnly - Whether an enclosing suite is `.only`.
   * @returns A promise that settles once the suite has run.
   */
  async runSuite(
    suite: SuiteEntry,
    path: string[],
    chain: SuiteEntry[],
    underOnly: boolean,
  ): Promise<void> {
    const inOnly = underOnly || suite.mode === "only";
    const runnable = suite.children.filter((child) => this.#selected(child, inOnly));
    if (runnable.length === 0) {
      this.reportAll(suite, path, "skip");
      return;
    }

    // `beforeAll` hooks; a failure fails every test in the suite.
    const cleanups: HookFunction[] = [];
    for (const hook of suite.beforeAll) {
      try {
        const cleanup = await withTimeout(hook.fn, hook.timeout, "beforeAll hook");
        if (typeof cleanup === "function") {
          cleanups.unshift(cleanup as HookFunction);
        }
      } catch (error) {
        this.reportAll(suite, path, "fail", serializeError(error));
        await this.#afterAll(suite, path, cleanups);
        return;
      }
    }

    for (const child of suite.children) {
      const childPath = child.kind === "suite" ? [...path, child.name] : path;
      if (!this.#selected(child, inOnly)) {
        if (child.kind === "suite") {
          this.reportAll(child, childPath, "skip");
        } else {
          this.report({
            type: "test",
            path,
            name: child.name,
            state: child.mode === "todo" ? "todo" : "skip",
            duration: 0,
          });
        }
      } else if (child.kind === "suite") {
        await this.runSuite(child, childPath, [...chain, child], inOnly);
      } else {
        await this.#runTest(child, path, chain);
      }
    }

    await this.#afterAll(suite, path, cleanups);
  }

  /**
   * Run `beforeAll` cleanups and `afterAll` hooks, reporting failures.
   *
   * @param suite - The suite.
   * @param path - Its path.
   * @param cleanups - Cleanups returned by `beforeAll` hooks, innermost first.
   * @returns A promise that settles once they have run.
   */
  async #afterAll(suite: SuiteEntry, path: string[], cleanups: HookFunction[]): Promise<void> {
    const hooks = [...cleanups.map((fn) => ({ fn, timeout: DEFAULT_TIMEOUT })), ...suite.afterAll];
    for (const hook of hooks) {
      try {
        await withTimeout(hook.fn, hook.timeout, "afterAll hook");
      } catch (error) {
        this.report({
          type: "hook",
          path,
          name: "afterAll",
          state: "fail",
          duration: 0,
          error: serializeError(error),
        });
      }
    }
  }

  /**
   * Run one test with the `beforeEach` and `afterEach` hooks of its suites.
   *
   * @param entry - The test.
   * @param path - Its suites' names.
   * @param chain - Its suites, outermost first.
   * @returns A promise that settles once the test has run.
   */
  async #runTest(entry: TestEntry, path: string[], chain: SuiteEntry[]): Promise<void> {
    const start = monotonicMs();
    let error: unknown = undefined;
    let failed = false;
    let skipped = false;
    const fail = (thrown: unknown): void => {
      if (thrown instanceof SkipSignal) {
        skipped = true;
      } else if (!failed) {
        failed = true;
        error = thrown;
      }
    };

    // `beforeEach` from the outermost suite in, then the test, then cleanups and `afterEach` from
    // the innermost suite out, which run even if the test failed.
    const cleanups: HookFunction[] = [];
    try {
      for (const suite of chain) {
        for (const hook of suite.beforeEach) {
          const cleanup = await withTimeout(hook.fn, hook.timeout, "beforeEach hook");
          if (typeof cleanup === "function") {
            cleanups.unshift(cleanup as HookFunction);
          }
        }
      }
      const context: TestContext = {
        expect,
        skip(): never {
          throw new SkipSignal();
        },
      };
      const body = entry.fn;
      if (body !== undefined) {
        await withTimeout(() => body(context), entry.timeout, "test");
      }
    } catch (thrown) {
      fail(thrown);
    }
    const afterHooks = [
      ...cleanups.map((fn) => ({ fn, timeout: DEFAULT_TIMEOUT })),
      ...[...chain].reverse().flatMap((suite) => suite.afterEach),
    ];
    for (const hook of afterHooks) {
      try {
        await withTimeout(hook.fn, hook.timeout, "afterEach hook");
      } catch (thrown) {
        fail(thrown);
      }
    }

    const duration = monotonicMs() - start;
    if (failed) {
      this.report({
        type: "test",
        path,
        name: entry.name,
        state: "fail",
        duration,
        error: serializeError(error),
      });
    } else {
      this.report({
        type: "test",
        path,
        name: entry.name,
        state: skipped ? "skip" : "pass",
        duration,
      });
    }
  }
}

/**
 * Collect and run every registered test.
 *
 * @param report - Receives each result as soon as it is known.
 * @returns The number of failures (failed tests and failed hooks).
 */
export async function runTests(report: (result: TestReport) => void): Promise<number> {
  const runner = new Runner(report);
  await collect(root, [], (result) => runner.report(result));
  runner.onlyMode = containsOnly(root);
  await runner.runSuite(root, [], [root], false);
  return runner.failed;
}
