/**
 * `expect`: the matchers of vitest's `expect` that the unit tests use, with `.not`, `.resolves`,
 * `.rejects`, `expect.poll` and the common asymmetric matchers.
 */
import {
  AnyOf,
  Anything,
  ArrayContaining,
  AsymmetricMatcher,
  ObjectContaining,
  StringContaining,
  StringMatching,
  equals,
} from "./equals.js";
import { format } from "./format.js";
import { sleep } from "./host.js";

/** A failed assertion; `actual` and `expected` are printed values, for the driver's diff. */
export class AssertionError extends Error {
  readonly actual: string | undefined;
  readonly expected: string | undefined;

  /**
   * @param message - What failed.
   * @param actual - The value under test, printed.
   * @param expected - The expected value, printed.
   */
  constructor(message: string, actual?: string, expected?: string) {
    super(message);
    this.name = "AssertionError";
    this.actual = actual;
    this.expected = expected;
  }
}

/** What a matcher found. */
interface MatchResult {
  /** Whether the value matched (before `.not` is applied). */
  pass: boolean;
  /** Describes the check, for example `"to be 3"`; prefixed with `"expected <value> "`. */
  description: string;
  /** The expected value for a diff, if one makes sense. */
  expected?: unknown;
}

/** How a matcher receives the value under test. */
interface MatchContext {
  /** The value: the `expect` argument, or what the promise settled with. */
  received: unknown;
  /** Whether the value is a rejection reason (`.rejects`), so `toThrow` uses it as the error. */
  rejected: boolean;
}

/** A matcher implementation. */
type Matcher = (context: MatchContext, ...args: unknown[]) => MatchResult;

/**
 * What a function threw, or that it didn't throw.
 *
 * @param context - The matcher context.
 * @returns The thrown value, if any.
 */
function thrownBy(context: MatchContext): { threw: boolean; error: unknown } {
  if (context.rejected) {
    return { threw: true, error: context.received };
  }
  if (typeof context.received !== "function") {
    throw new AssertionError(`expected a function to call, got ${format(context.received)}`);
  }
  try {
    (context.received as () => unknown)();
  } catch (error) {
    return { threw: true, error };
  }
  return { threw: false, error: undefined };
}

/**
 * The message of a thrown value.
 *
 * @param error - The thrown value.
 * @returns Its `message`, or the value as a string.
 */
function messageOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * Compare two numbers or bigints with an operator.
 *
 * @param name - The operator's description.
 * @param compare - The comparison.
 * @returns The matcher.
 */
function numeric(
  name: string,
  compare: (left: number | bigint, right: number | bigint) => boolean,
): Matcher {
  return ({ received }, expected) => {
    if (
      (typeof received !== "number" && typeof received !== "bigint") ||
      (typeof expected !== "number" && typeof expected !== "bigint")
    ) {
      throw new AssertionError(
        `${name}: expected numbers, got ${format(received)} and ${format(expected)}`,
      );
    }
    return { pass: compare(received, expected), description: `${name} ${format(expected)}` };
  };
}

/**
 * Look up a property path such as `"a.b"` or `["a", "b"]`.
 *
 * @param object - The object.
 * @param path - The path.
 * @returns Whether every step exists, and the value found.
 */
function propertyAt(object: unknown, path: unknown): { found: boolean; value: unknown } {
  const steps = Array.isArray(path) ? path.map(String) : String(path).split(".");
  let current = object;
  for (const step of steps) {
    if (current === null || current === undefined || !(step in Object(current))) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[step];
  }
  return { found: true, value: current };
}

/** The matchers, by name. */
const MATCHERS: Record<string, Matcher> = {
  toBe: ({ received }, expected) => ({
    pass: Object.is(received, expected),
    description: `to be ${format(expected)} // Object.is equality`,
    expected,
  }),
  toEqual: ({ received }, expected) => ({
    pass: equals(received, expected, { strict: false, subset: false }),
    description: `to deeply equal ${format(expected)}`,
    expected,
  }),
  toStrictEqual: ({ received }, expected) => ({
    pass: equals(received, expected, { strict: true, subset: false }),
    description: `to strictly equal ${format(expected)}`,
    expected,
  }),
  toMatchObject: ({ received }, expected) => ({
    pass:
      typeof received === "object" &&
      received !== null &&
      equals(received, expected, { strict: false, subset: true }),
    description: `to match object ${format(expected)}`,
    expected,
  }),
  toBeNull: ({ received }) => ({ pass: received === null, description: "to be null" }),
  toBeUndefined: ({ received }) => ({
    pass: received === undefined,
    description: "to be undefined",
  }),
  toBeDefined: ({ received }) => ({ pass: received !== undefined, description: "to be defined" }),
  toBeTruthy: ({ received }) => ({ pass: Boolean(received), description: "to be truthy" }),
  toBeFalsy: ({ received }) => ({ pass: !received, description: "to be falsy" }),
  toBeNaN: ({ received }) => ({ pass: Number.isNaN(received), description: "to be NaN" }),
  toBeInstanceOf: ({ received }, type) => ({
    pass: typeof type === "function" && received instanceof type,
    description: `to be an instance of ${(type as { name?: string } | null)?.name ?? format(type)}`,
  }),
  toBeTypeOf: ({ received }, type) => ({
    pass: typeof received === type,
    description: `to be type of ${format(type)}`,
  }),
  toBeGreaterThan: numeric("to be greater than", (left, right) => left > right),
  toBeGreaterThanOrEqual: numeric("to be greater than or equal to", (left, right) => left >= right),
  toBeLessThan: numeric("to be less than", (left, right) => left < right),
  toBeLessThanOrEqual: numeric("to be less than or equal to", (left, right) => left <= right),
  toBeCloseTo: ({ received }, expected, digits = 2) => ({
    pass: Math.abs(Number(received) - Number(expected)) < 10 ** -Number(digits) / 2,
    description: `to be close to ${format(expected)} (${String(digits)} digits)`,
  }),
  toMatch: ({ received }, pattern) => ({
    pass:
      typeof received === "string" &&
      (pattern instanceof RegExp ? pattern.test(received) : received.includes(String(pattern))),
    description: `to match ${format(pattern)}`,
  }),
  toContain: ({ received }, item) => {
    let pass = false;
    if (typeof received === "string") {
      pass = received.includes(String(item));
    } else if (received !== null && typeof received === "object" && Symbol.iterator in received) {
      pass = [...(received as Iterable<unknown>)].some((candidate) => candidate === item);
    }
    return { pass, description: `to contain ${format(item)}` };
  },
  toContainEqual: ({ received }, item) => ({
    pass: [...(received as Iterable<unknown>)].some((candidate) =>
      equals(candidate, item, { strict: false, subset: false }),
    ),
    description: `to contain equal ${format(item)}`,
  }),
  toHaveLength: ({ received }, length) => ({
    pass: (received as { length?: unknown } | null)?.length === length,
    description: `to have length ${format(length)}`,
    expected: length,
  }),
  toHaveProperty: ({ received }, ...args) => {
    const [path, value] = args;
    const { found, value: actual } = propertyAt(received, path);
    const checkValue = args.length > 1;
    return {
      pass: found && (!checkValue || equals(actual, value, { strict: false, subset: false })),
      description: `to have property ${format(path)}${checkValue ? ` with value ${format(value)}` : ""}`,
    };
  },
  toThrow: (context, expected) => {
    const { threw, error } = thrownBy(context);
    if (!threw) {
      return {
        pass: false,
        description: `to throw${expected === undefined ? "" : ` ${format(expected)}`}`,
      };
    }
    let pass = true;
    if (typeof expected === "string") {
      pass = messageOf(error).includes(expected);
    } else if (expected instanceof RegExp) {
      pass = expected.test(messageOf(error));
    } else if (typeof expected === "function") {
      pass = error instanceof expected;
    } else if (expected instanceof AsymmetricMatcher) {
      pass = expected.matches(error);
    } else if (expected instanceof Error) {
      pass = messageOf(error) === expected.message;
    } else if (typeof expected === "object" && expected !== null) {
      pass = equals(error, expected, { strict: false, subset: true });
    }
    const name = typeof expected === "function" ? (expected as { name?: string }).name : undefined;
    return {
      pass,
      description: `to throw ${name ?? format(expected)}, threw ${format(error)}`,
    };
  },
};
MATCHERS.toThrowError = MATCHERS.toThrow as Matcher;

/** The matchers, as `expect(value)` returns them. */
export type Assertion = Record<string, (...args: unknown[]) => unknown> & {
  readonly not: Assertion;
  readonly resolves: Assertion;
  readonly rejects: Assertion;
};

/** How an assertion gets its value. */
type Mode = "sync" | "resolves" | "rejects";

/**
 * Apply a matcher and throw if it fails.
 *
 * @param name - The matcher's name.
 * @param context - The value under test.
 * @param negated - Whether `.not` was used.
 * @param args - The matcher's arguments.
 * @param message - The custom message passed to `expect`, if any.
 */
function check(
  name: string,
  context: MatchContext,
  negated: boolean,
  args: unknown[],
  message: string | undefined,
): void {
  const matcher = MATCHERS[name];
  if (matcher === undefined) {
    throw new TypeError(`expect(…).${name} is not supported by the component test harness`);
  }
  const result = matcher(context, ...args);
  if (result.pass === negated) {
    const printed = context.rejected
      ? `promise rejecting with ${format(context.received)}`
      : format(context.received);
    const text = `expected ${printed} ${negated ? "not " : ""}${result.description}`;
    const diff = !negated && "expected" in result;
    throw new AssertionError(
      message === undefined ? text : `${message}: ${text}`,
      diff ? format(context.received) : undefined,
      diff ? format(result.expected) : undefined,
    );
  }
}

/**
 * Build the matcher object for a value.
 *
 * @param received - The value under test.
 * @param negated - Whether `.not` was used.
 * @param mode - Whether the value is used as is or awaited.
 * @param message - The custom message passed to `expect`, if any.
 * @returns The assertion.
 */
function assertion(
  received: unknown,
  negated: boolean,
  mode: Mode,
  message: string | undefined,
): Assertion {
  const target = {} as Assertion;
  for (const name of Object.keys(MATCHERS)) {
    target[name] = (...args: unknown[]): unknown => {
      if (mode === "sync") {
        check(name, { received, rejected: false }, negated, args, message);
        return undefined;
      }
      return Promise.resolve(received).then(
        (value) => {
          if (mode === "rejects") {
            throw new AssertionError(
              `expected promise to reject, it resolved with ${format(value)}`,
            );
          }
          check(name, { received: value, rejected: false }, negated, args, message);
        },
        (reason: unknown) => {
          if (mode === "resolves") {
            throw new AssertionError(
              `expected promise to resolve, it rejected with ${format(reason)}`,
            );
          }
          check(name, { received: reason, rejected: true }, negated, args, message);
        },
      );
    };
  }
  Object.defineProperties(target, {
    not: { get: () => assertion(received, !negated, mode, message) },
    resolves: { get: () => assertion(received, negated, "resolves", message) },
    rejects: { get: () => assertion(received, negated, "rejects", message) },
  });
  return target;
}

/** Options of `expect.poll`. */
interface PollOptions {
  /** How long to keep trying, in milliseconds (default 1000). */
  timeout?: number;
  /** How long to wait between tries, in milliseconds (default 50). */
  interval?: number;
}

/**
 * `expect.poll(fn)`: matchers that call `fn` until the assertion passes or the timeout elapses.
 *
 * @param poll - Produces the value (may return a promise).
 * @param options - Timeout and interval.
 * @param negated - Whether `.not` was used.
 * @returns The assertion; every matcher returns a promise.
 */
function pollAssertion(poll: () => unknown, options: PollOptions = {}, negated = false): Assertion {
  const timeout = options.timeout ?? 1000;
  const interval = options.interval ?? 50;
  const target = {} as Assertion;
  for (const name of Object.keys(MATCHERS)) {
    target[name] = async (...args: unknown[]): Promise<void> => {
      let waited = 0;
      for (;;) {
        try {
          check(name, { received: await poll(), rejected: false }, negated, args, undefined);
          return;
        } catch (error) {
          if (waited >= timeout) {
            throw error;
          }
        }
        await sleep(interval).done;
        waited += interval;
      }
    };
  }
  Object.defineProperty(target, "not", { get: () => pollAssertion(poll, options, !negated) });
  return target;
}

/** The `expect` function and its static helpers. */
export interface Expect {
  (received: unknown, message?: string): Assertion;
  poll(poll: () => unknown, options?: PollOptions): Assertion;
  stringMatching(pattern: RegExp | string): AsymmetricMatcher;
  stringContaining(text: string): AsymmetricMatcher;
  any(type: unknown): AsymmetricMatcher;
  anything(): AsymmetricMatcher;
  objectContaining(object: object): AsymmetricMatcher;
  arrayContaining(array: unknown[]): AsymmetricMatcher;
}

/** vitest's `expect`. */
export const expect: Expect = Object.assign(
  (received: unknown, message?: string): Assertion => assertion(received, false, "sync", message),
  {
    poll: (poll: () => unknown, options?: PollOptions): Assertion => pollAssertion(poll, options),
    stringMatching: (pattern: RegExp | string): AsymmetricMatcher => new StringMatching(pattern),
    stringContaining: (text: string): AsymmetricMatcher => new StringContaining(text),
    any: (type: unknown): AsymmetricMatcher => new AnyOf(type),
    anything: (): AsymmetricMatcher => new Anything(),
    objectContaining: (object: object): AsymmetricMatcher => new ObjectContaining(object),
    arrayContaining: (array: unknown[]): AsymmetricMatcher => new ArrayContaining(array),
  },
);
