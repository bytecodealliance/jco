/**
 * The WPT runner inside an area's component.
 *
 * `run` installs the WinterTC exports as globals (per `WINTERTC_GLOBALS`), prints a `hello` event
 * listing them, then runs the manifest entries whose indices are given as command-line arguments,
 * one after another. For each file it:
 *
 * 1. takes a {@link RealmSnapshot} and wraps `setTimeout`/`setInterval` to track the file's timers;
 * 2. installs the harness plumbing of a WPT global scope (`self`, `GLOBAL`, `location`,
 *    `META_TITLE`, and a `fetch` that serves relative URLs from the files embedded in the
 *    component);
 * 3. evaluates a fresh copy of `testharness.js`, hooks its completion callback, and evaluates the
 *    file's scripts (see {@link wrapScripts});
 * 4. waits for the harness to complete, calling its `timeout()` after the file's timeout;
 * 5. clears the file's remaining timers, restores the realm, and prints a `result` event.
 *
 * Results are printed as {@link LINE_PREFIX} plus JSON, ASCII only, on the runner's own stdout
 * stream; `start` is flushed before each file runs so the driver knows which file was running if
 * the component hangs or traps.
 */
import { WINTERTC_GLOBALS } from "../globals.js";
import type { FileResult, SubtestResult } from "../types.js";
import { RealmSnapshot } from "./isolation.js";
import { StdoutLines, commandArguments, decodeBase64, sleep } from "./host.js";
import { LINE_PREFIX } from "./protocol.js";
import type { EmbeddedFiles, ManifestEntry, RunnerEvent } from "./protocol.js";

/** Captured before any test runs, since tests may patch them. */
const indirectEval: (source: string) => unknown = eval;
const apply = Reflect.apply;
const defineProperty = Reflect.defineProperty;
const deleteProperty = Reflect.deleteProperty;
const stringify = JSON.stringify;
const parse = JSON.parse;
const decodeComponent = decodeURIComponent;
const numberToString = Number.prototype.toString;
const StringConstructor = String;
const ProxyConstructor = Proxy;
const PromiseConstructor = Promise;
const TypeErrorConstructor = TypeError;
const Uint8ArrayConstructor = Uint8Array;
const stringReplace = String.prototype.replace;
const stringSlice = String.prototype.slice;
const stringSplit = String.prototype.split;
const arrayJoin = Array.prototype.join;

/** Grace period after calling the harness's `timeout()` before giving up on it. */
const TIMEOUT_GRACE_MS = 1000;

/** How long the runner waits for the API's console output to be flushed before it exits. */
const OUTPUT_FLUSH_TIMEOUT_MS = 5000;

/** Longest message kept per subtest or harness status. */
const MAX_MESSAGE_LENGTH = 2000;

/** Subtest status names, indexed by testharness.js's numeric status. */
const SUBTEST_STATUSES: SubtestResult["status"][] = [
  "PASS",
  "FAIL",
  "TIMEOUT",
  "NOTRUN",
  "PRECONDITION_FAILED",
];

/** Harness status names, indexed by testharness.js's numeric status. */
const HARNESS_STATUSES: FileResult["harness"][] = ["OK", "ERROR", "TIMEOUT", "PRECONDITION_FAILED"];

/** What the area's generated entry passes in. */
export interface RunnerOptions {
  /** The WinterTC module namespace whose exports become globals. */
  api: Readonly<Record<string, unknown>>;
  /** Every test of the area, indexed by the command-line arguments. */
  manifest: ManifestEntry[];
  /** `testharness.js`, the tests' scripts and their fetchable resources. */
  files: EmbeddedFiles;
}

/** A subtest as testharness.js reports it to completion callbacks. */
interface HarnessTest {
  name: unknown;
  status: number;
  message: unknown;
}

/** The harness status as testharness.js reports it to completion callbacks. */
interface HarnessStatus {
  status: number;
  message: unknown;
}

/** The harness functions the runner calls on the global object. */
interface HarnessGlobals {
  add_completion_callback(callback: (tests: HarnessTest[], status: HarnessStatus) => void): void;
  done(): void;
  timeout(): void;
}

/**
 * Build the `wasi:cli/run` export of an area's component.
 *
 * @param options - The API, manifest and embedded files.
 * @returns The object to export as `run`.
 */
export function createRunner(options: RunnerOptions): { run(): Promise<void> } {
  return {
    async run(): Promise<void> {
      const out = new StdoutLines();
      const emit = (event: RunnerEvent): void => {
        out.write(LINE_PREFIX + toAscii(stringify(event)));
      };
      emit({ event: "hello", provided: installGlobals(options.api) });

      for (const argument of commandArguments()) {
        const index = Number(argument);
        const entry = options.manifest[index];
        if (entry === undefined) {
          continue;
        }
        emit({ event: "start", index });
        await out.flush();
        const { result, leaks } = await runFile(entry, options);
        emit({ event: "result", index, result });
        if (leaks.length > 0) {
          emit({ event: "leak", index, leaks });
          break;
        }
      }
      // The process ends when `run` returns: let the API's own console output reach the host.
      const flushOutput = options.api.flushOutput;
      if (typeof flushOutput === "function") {
        await settlesWithin(
          apply(PromiseConstructor.prototype.then, apply(flushOutput, undefined, []), [
            (): undefined => undefined,
            (): undefined => undefined,
          ]) as Promise<void>,
          OUTPUT_FLUSH_TIMEOUT_MS,
        );
      }
      await out.close();
    },
  };
}

/**
 * Install the WinterTC exports as globals. A global whose export is missing is deleted, so that
 * QuickJS's own `atob`, `performance`, `queueMicrotask` and `DOMException` never stand in for the
 * implementation under test.
 *
 * @param api - The WinterTC module namespace.
 * @returns The names of the globals installed.
 */
function installGlobals(api: Readonly<Record<string, unknown>>): string[] {
  const provided: string[] = [];
  for (const globalName of Object.keys(WINTERTC_GLOBALS)) {
    const value = api[WINTERTC_GLOBALS[globalName]!];
    if (value === undefined) {
      deleteProperty(globalThis, globalName);
      continue;
    }
    defineProperty(globalThis, globalName, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    provided.push(globalName);
  }
  return provided;
}

/**
 * Run one test file and put the realm back afterwards.
 *
 * @param entry - The test.
 * @param options - The runner's options.
 * @returns The file's result, and changes to the realm that could not be undone.
 */
async function runFile(
  entry: ManifestEntry,
  options: RunnerOptions,
): Promise<{ result: Omit<FileResult, "key">; leaks: string[] }> {
  const snapshot = new RealmSnapshot();
  const messages: string[] = [];
  const timers = trackTimers();
  installHarnessGlobals(entry, options);

  // The completion callback only records what it was given: the test may have patched the
  // built-ins the conversion would use, and the realm is restored before converting.
  let completion: { tests: HarnessTest[]; status: HarnessStatus } | null = null;
  let completed = (): void => undefined;
  const whenCompleted = new PromiseConstructor<void>((resolve) => {
    completed = resolve;
  });
  const harness = globalThis as unknown as HarnessGlobals;

  let loaded = false;
  try {
    indirectEval(options.files.scripts["resources/testharness.js"]!);
    harness.add_completion_callback((tests, status) => {
      completion ??= { tests, status };
      completed();
    });
    loaded = true;
  } catch (error) {
    messages.push(`testharness.js failed to load: ${describeError(error)}`);
  }

  if (loaded) {
    const failure = evaluateScripts(entry, options.files);
    if (failure !== null) {
      messages.push(failure);
      // Let the tests registered so far finish rather than waiting for the timeout.
      try {
        harness.done();
      } catch (error) {
        messages.push(`done() failed: ${describeError(error)}`);
      }
    }

    // The shell environment has no harness timeout of its own; enforce one here.
    if (!(await settlesWithin(whenCompleted, entry.timeoutMs))) {
      messages.push(`Timed out after ${entry.timeoutMs} ms`);
      try {
        harness.timeout();
      } catch (error) {
        messages.push(`timeout() failed: ${describeError(error)}`);
      }
      await settlesWithin(whenCompleted, TIMEOUT_GRACE_MS);
    }
  }

  timers.clearAll();
  // Let callbacks already queued by the file run before the realm is restored.
  await sleep(0).done;
  const leaks = snapshot.restore();
  return { result: toResult(completion, messages), leaks };
}

/**
 * Wait for a promise, up to a deadline.
 *
 * @param promise - A promise that never rejects.
 * @param ms - The deadline.
 * @returns Whether the promise settled in time.
 */
function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  const timer = sleep(ms);
  return new PromiseConstructor<boolean>((resolve) => {
    apply(PromiseConstructor.prototype.then, promise, [
      (): void => {
        timer.cancel();
        resolve(true);
      },
    ]);
    apply(PromiseConstructor.prototype.then, timer.done, [(): void => resolve(false)]);
  });
}

/**
 * Turn the harness's report into a result.
 *
 * @param completion - What the completion callback received, or `null` if it never ran.
 * @param messages - Problems the runner noticed.
 * @returns The result.
 */
function toResult(
  completion: { tests: HarnessTest[]; status: HarnessStatus } | null,
  messages: string[],
): Omit<FileResult, "key"> {
  if (completion === null) {
    return {
      harness: messages.some((message) => message.startsWith("Timed out")) ? "TIMEOUT" : "ERROR",
      harnessMessage: messages.join("\n") || "the harness never completed",
      subtests: [],
    };
  }
  const { tests, status } = completion;
  let harness = HARNESS_STATUSES[status.status] ?? "ERROR";
  if (status.message !== null && status.message !== undefined) {
    messages.unshift(StringConstructor(status.message));
  }
  if (harness === "OK" && messages.length > 0) {
    harness = "ERROR";
  }
  const subtests: SubtestResult[] = [];
  for (const test of tests) {
    subtests.push({
      name: StringConstructor(test.name),
      status: SUBTEST_STATUSES[test.status] ?? "FAIL",
      message:
        test.message === null || test.message === undefined
          ? undefined
          : truncate(StringConstructor(test.message)),
    });
  }
  return {
    harness,
    harnessMessage: messages.length > 0 ? truncate(messages.join("\n")) : undefined,
    subtests,
  };
}

/**
 * Evaluate a test's scripts. They run in one function so that their top-level declarations are
 * shared between them (as between the classic scripts of one page) but disappear with the file:
 * global `let`, `const` and `class` bindings can't be removed from a realm, so evaluating each
 * script at global scope would make the next file that declares the same name fail. A strict test
 * file runs in a nested strict function so that its own strictness is kept.
 *
 * @param entry - The test.
 * @param files - The embedded files.
 * @returns A message if a script failed to load, else `null`.
 */
function evaluateScripts(entry: ManifestEntry, files: EmbeddedFiles): string | null {
  const { scripts } = entry;
  let current = 0;
  let wrapper: unknown;
  try {
    wrapper = indirectEval(wrapScripts(entry, files));
  } catch (error) {
    return `Error loading /${scripts[findUnparsable(entry, files)]}: ${describeError(error)}`;
  }
  try {
    const mark = (index: number): void => {
      current = index;
    };
    apply(wrapper as (...args: unknown[]) => void, globalThis, [mark, publishGlobal]);
  } catch (error) {
    return `Error loading /${scripts[current]}: ${describeError(error)}`;
  }
  return null;
}

/**
 * The source of a function that evaluates a test's scripts in order, calling its first argument
 * with each script's index before running it. Its second argument publishes the scripts'
 * top-level `function` and `var` bindings as accessors on the global object, as a browser would
 * (helpers such as idlharness.js look up `globalThis.fetch_spec`).
 *
 * @param entry - The test.
 * @param files - The embedded files.
 * @returns Source text that evaluates to the function.
 */
function wrapScripts(entry: ManifestEntry, files: EmbeddedFiles): string {
  const last = entry.scripts.length - 1;
  const publish = (scripts: string[]): string => {
    const lines: string[] = [];
    for (const script of scripts) {
      for (const name of files.declarations[script] ?? []) {
        lines.push(
          `__wptGlobal(${stringify(name)}, function () { return ${name}; }, function (v) { ${name} = v; });`,
        );
      }
    }
    return apply(arrayJoin, lines, ["\n"]) as string;
  };
  const nested = entry.strict ? [entry.scripts[last]!] : [];
  const outer = entry.strict ? entry.scripts.slice(0, last) : entry.scripts;
  const parts = ["(function (__wptScript, __wptGlobal) {", publish(outer)];
  entry.scripts.forEach((script, index) => {
    const source = files.scripts[script] ?? `throw new Error("missing script /${script}");`;
    parts.push(`;__wptScript(${index});`);
    if (index === last && entry.strict) {
      parts.push(`(function () {\n"use strict";\n${publish(nested)}\n${source}\n}).call(this);`);
    } else {
      parts.push(source);
    }
  });
  parts.push("})");
  return apply(arrayJoin, parts, ["\n"]) as string;
}

/**
 * Define a global accessor for a script's top-level binding; see {@link wrapScripts}.
 *
 * @param name - The binding's name.
 * @param get - Reads the binding.
 * @param set - Writes the binding.
 */
function publishGlobal(name: string, get: () => unknown, set: (value: unknown) => void): void {
  defineProperty(globalThis, name, { get, set, enumerable: true, configurable: true });
}

/**
 * Find the script that makes the wrapper fail to parse.
 *
 * @param entry - The test.
 * @param files - The embedded files.
 * @returns Its index, or the test file's if each script parses on its own.
 */
function findUnparsable(entry: ManifestEntry, files: EmbeddedFiles): number {
  for (let index = 0; index < entry.scripts.length; index++) {
    try {
      indirectEval(`(function () {\n${files.scripts[entry.scripts[index]!] ?? ""}\n})`);
    } catch {
      return index;
    }
  }
  return entry.scripts.length - 1;
}

/**
 * Wrap `setTimeout` and `setInterval` to record the file's timers, so that they can be cleared
 * when it ends. The wrappers are proxies, so `name`, `length` and identity checks within the file
 * behave as for the originals.
 *
 * @returns A function clearing every timer the file started.
 */
function trackTimers(): { clearAll(): void } {
  const global = globalThis as unknown as Record<string, unknown>;
  const started: { id: unknown; clear: unknown }[] = [];
  const pairs: [string, string][] = [
    ["setTimeout", "clearTimeout"],
    ["setInterval", "clearInterval"],
  ];
  for (const [setName, clearName] of pairs) {
    const set = global[setName];
    const clear = global[clearName];
    if (typeof set !== "function") {
      continue;
    }
    global[setName] = new ProxyConstructor(set, {
      apply(target, thisArg, args): unknown {
        const id = apply(target as (...values: unknown[]) => unknown, thisArg, args);
        started.push({ id, clear });
        return id;
      },
    });
  }
  return {
    clearAll(): void {
      for (const { id, clear } of started) {
        if (typeof clear === "function") {
          try {
            apply(clear, undefined, [id]);
          } catch {
            // The timer is gone either way.
          }
        }
      }
    },
  };
}

/**
 * Install what WPT expects of a global scope besides the APIs: `self`, `GLOBAL`, `location`,
 * `META_TITLE`, and a `fetch` that serves relative URLs from the embedded resources and passes
 * absolute ones to the implementation's `fetch`.
 *
 * @param entry - The test.
 * @param options - The runner's options.
 */
function installHarnessGlobals(entry: ManifestEntry, options: RunnerOptions): void {
  const global = globalThis as unknown as Record<string, unknown>;
  const href = `http://web-platform.test:8000/${entry.path}${entry.variant}`;
  global.self = globalThis;
  global.GLOBAL = {
    isWindow: (): boolean => false,
    isWorker: (): boolean => false,
    isShadowRealm: (): boolean => false,
  };
  if (entry.title !== undefined) {
    global.META_TITLE = entry.title;
  }
  global.location = {
    href,
    origin: "http://web-platform.test:8000",
    protocol: "http:",
    host: "web-platform.test:8000",
    hostname: "web-platform.test",
    port: "8000",
    pathname: `/${entry.path}`,
    search: entry.variant,
    hash: "",
    toString: (): string => href,
  };

  const implementationFetch = options.api.fetch;
  const resources = options.files.resources;
  global.fetch = function fetch(input: unknown, init?: unknown): Promise<unknown> {
    const text =
      typeof input === "string"
        ? input
        : typeof input === "object" &&
            input !== null &&
            typeof (input as { href?: unknown }).href === "string" &&
            !("method" in input)
          ? (input as { href: string }).href
          : null;
    if (text !== null && !/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      const path = resolveResource(entry.path, text);
      const base64 = resources[path];
      if (base64 === undefined) {
        return PromiseConstructor.reject(new TypeErrorConstructor(`Failed to fetch ${text}`));
      }
      const body = new Uint8ArrayConstructor(decodeBase64(base64));
      const ResponseClass = global.Response as (new (body: Uint8Array) => unknown) | undefined;
      return PromiseConstructor.resolve(
        typeof ResponseClass === "function" ? new ResponseClass(body) : jsonResponse(body),
      );
    }
    if (typeof implementationFetch === "function") {
      return apply(implementationFetch, undefined, [input, init]) as Promise<unknown>;
    }
    return PromiseConstructor.reject(new TypeErrorConstructor("fetch is not implemented"));
  };
}

/**
 * Stand in for `Response` while the implementation has none, for tests that only load JSON vectors
 * (`fetch_json()` in `testharness.js`).
 *
 * @param body - The resource, as UTF-8 JSON.
 * @returns An object with the `Response` members those tests use.
 */
function jsonResponse(body: Uint8Array): { ok: boolean; json(): Promise<unknown> } {
  return {
    ok: true,
    async json(): Promise<unknown> {
      // Decoded by the engine, since the `TextDecoder` here is the one under test.
      let escaped = "";
      for (let i = 0; i < body.length; i++) {
        const byte = body[i] as number;
        escaped += (byte < 0x10 ? "%0" : "%") + apply(numberToString, byte, [16]);
      }
      return parse(decodeComponent(escaped));
    },
  };
}

/**
 * Resolve a relative URL against a test's path, the way the WPT server maps URLs to files.
 *
 * @param testPath - The test path relative to the WPT root.
 * @param url - The URL as written: root-relative (`/x`) or relative to the test.
 * @returns The path relative to the WPT root.
 */
export function resolveResource(testPath: string, url: string): string {
  const withoutQuery = apply(stringReplace, url, [/[?#].*$/, ""]) as string;
  const base = withoutQuery.startsWith("/")
    ? []
    : (apply(stringSplit, testPath, ["/"]) as string[]).slice(0, -1);
  const segments: string[] = [...base];
  for (const segment of apply(stringSplit, withoutQuery, ["/"]) as string[]) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return apply(arrayJoin, segments, ["/"]) as string;
}

/**
 * Render a thrown value for a message.
 *
 * @param error - The thrown value.
 * @returns The value and the first lines of its stack.
 */
function describeError(error: unknown): string {
  try {
    const text = StringConstructor(error);
    const stack =
      typeof error === "object" && error !== null
        ? (error as { stack?: unknown }).stack
        : undefined;
    if (typeof stack !== "string" || stack === "") {
      return text;
    }
    const lines = (apply(stringSplit, stack, ["\n"]) as string[]).slice(0, 4);
    return `${text}\n${apply(arrayJoin, lines, ["\n"]) as string}`;
  } catch {
    return "(unprintable value)";
  }
}

/**
 * Shorten a message.
 *
 * @param text - The message.
 * @returns At most {@link MAX_MESSAGE_LENGTH} code units.
 */
function truncate(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH
    ? `${apply(stringSlice, text, [0, MAX_MESSAGE_LENGTH]) as string}…`
    : text;
}

/**
 * Escape every non-ASCII code unit of JSON text, so result lines are pure ASCII and lone
 * surrogates in subtest names survive the trip.
 *
 * @param json - JSON text.
 * @returns The same JSON value, ASCII only.
 */
function toAscii(json: string): string {
  return apply(stringReplace, json, [
    /[\u007f-\uffff]/g,
    (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  ]) as string;
}
