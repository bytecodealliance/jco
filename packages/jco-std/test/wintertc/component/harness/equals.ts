/**
 * Deep equality for `toEqual`, `toStrictEqual` and `toMatchObject`, following the rules of
 * vitest's `equals`: primitives compare with `Object.is`, objects of different kinds never match,
 * iterables compare by their elements, and `toEqual` ignores properties that are `undefined`.
 */
import { AsymmetricMatcher, format } from "./format.js";

export { AsymmetricMatcher };

/** How strictly to compare. */
export interface EqualityOptions {
  /** `toStrictEqual`: compare constructors and `undefined` properties. */
  strict: boolean;
  /** `toMatchObject`: objects in `expected` need only be a subset of `actual`. */
  subset: boolean;
}

/**
 * Whether two values are deeply equal.
 *
 * @param actual - The value under test.
 * @param expected - The expected value; may contain asymmetric matchers.
 * @param options - How strictly to compare.
 * @returns Whether they are equal.
 */
export function equals(actual: unknown, expected: unknown, options: EqualityOptions): boolean {
  return equalValues(actual, expected, options, [], []);
}

/**
 * `Object.prototype.toString` of a value, for example `[object Map]`.
 *
 * @param value - The value.
 * @returns Its class tag.
 */
function tag(value: unknown): string {
  return Object.prototype.toString.call(value);
}

/**
 * Own enumerable string and symbol keys.
 *
 * @param object - The object.
 * @returns Its keys.
 */
function ownKeys(object: object): (string | symbol)[] {
  return [
    ...Object.keys(object),
    ...Object.getOwnPropertySymbols(object).filter((key) =>
      Object.prototype.propertyIsEnumerable.call(object, key),
    ),
  ];
}

/**
 * The deep comparison, tracking the objects being compared to stop at cycles.
 *
 * @param actual - The value under test.
 * @param expected - The expected value.
 * @param options - How strictly to compare.
 * @param actualSeen - Objects of `actual` being compared.
 * @param expectedSeen - Objects of `expected` being compared.
 * @returns Whether they are equal.
 */
function equalValues(
  actual: unknown,
  expected: unknown,
  options: EqualityOptions,
  actualSeen: unknown[],
  expectedSeen: unknown[],
): boolean {
  if (expected instanceof AsymmetricMatcher) {
    return expected.matches(actual);
  }
  if (actual instanceof AsymmetricMatcher) {
    return actual.matches(expected);
  }
  if (Object.is(actual, expected)) {
    return true;
  }
  if (
    typeof actual !== "object" ||
    typeof expected !== "object" ||
    actual === null ||
    expected === null
  ) {
    return false;
  }
  // `toMatchObject` with a plain object checks only that object's properties, whatever `actual` is.
  if (options.subset && !Array.isArray(expected) && isPlainObject(expected)) {
    return equalProperties(actual, expected, options, (left, right) =>
      equalValues(left, right, options, [...actualSeen, actual], [...expectedSeen, expected]),
    );
  }
  if (tag(actual) !== tag(expected)) {
    return false;
  }

  // Cycles: equal if both sides are at the same point in their cycle.
  const seenAt = actualSeen.indexOf(actual);
  if (seenAt !== -1) {
    return expectedSeen[seenAt] === expected;
  }
  const nextActual = [...actualSeen, actual];
  const nextExpected = [...expectedSeen, expected];
  const recurse = (left: unknown, right: unknown): boolean =>
    equalValues(left, right, options, nextActual, nextExpected);

  if (options.strict && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    return false;
  }
  if (actual instanceof Date && expected instanceof Date) {
    return Object.is(actual.getTime(), expected.getTime());
  }
  if (actual instanceof RegExp && expected instanceof RegExp) {
    return actual.source === expected.source && actual.flags === expected.flags;
  }
  if (actual instanceof Error && expected instanceof Error) {
    if (actual.name !== expected.name || actual.message !== expected.message) {
      return false;
    }
  }
  if (actual instanceof ArrayBuffer && expected instanceof ArrayBuffer) {
    return recurse(new Uint8Array(actual), new Uint8Array(expected));
  }
  if (actual instanceof DataView && expected instanceof DataView) {
    return recurse(
      new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength),
      new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength),
    );
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) {
      return false;
    }
    for (let i = 0; i < expected.length; i++) {
      if (options.strict && i in actual !== i in expected) {
        return false;
      }
      if (!recurse(actual[i], expected[i])) {
        return false;
      }
    }
    return true;
  }
  if (ArrayBuffer.isView(actual) && ArrayBuffer.isView(expected)) {
    const left = actual as unknown as ArrayLike<unknown>;
    const right = expected as unknown as ArrayLike<unknown>;
    if (left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < right.length; i++) {
      if (!Object.is(left[i], right[i])) {
        return false;
      }
    }
    return true;
  }
  if (actual instanceof Set && expected instanceof Set) {
    if (actual.size !== expected.size) {
      return false;
    }
    for (const value of expected) {
      if (!actual.has(value) && ![...actual].some((candidate) => recurse(candidate, value))) {
        return false;
      }
    }
    return true;
  }
  if (actual instanceof Map && expected instanceof Map) {
    if (actual.size !== expected.size) {
      return false;
    }
    for (const [key, value] of expected) {
      if (actual.has(key)) {
        if (!recurse(actual.get(key), value)) {
          return false;
        }
        continue;
      }
      const match = [...actual].some(
        ([candidateKey, candidate]) => recurse(candidateKey, key) && recurse(candidate, value),
      );
      if (!match) {
        return false;
      }
    }
    return true;
  }

  // Other iterables compare by their elements (and then by their own properties, below).
  if (!options.subset && isIterable(actual) && isIterable(expected)) {
    if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
      return false;
    }
    const left = [...actual];
    const right = [...expected];
    if (!recurse(left, right)) {
      return false;
    }
  }

  return equalProperties(actual, expected, options, recurse);
}

/**
 * Whether an object is a plain object (its prototype is `Object.prototype` or `null`).
 *
 * @param value - The object.
 * @returns Whether it is plain.
 */
function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Whether an object has a synchronous iterator.
 *
 * @param value - The object.
 * @returns Whether it is iterable.
 */
function isIterable(value: object): value is Iterable<unknown> {
  return typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function";
}

/**
 * Compare own enumerable properties.
 *
 * @param actual - The object under test.
 * @param expected - The expected object.
 * @param options - How strictly to compare.
 * @param recurse - Compares nested values.
 * @returns Whether the properties match.
 */
function equalProperties(
  actual: object,
  expected: object,
  options: EqualityOptions,
  recurse: (left: unknown, right: unknown) => boolean,
): boolean {
  const actualRecord = actual as Record<string | symbol, unknown>;
  const expectedRecord = expected as Record<string | symbol, unknown>;
  if (options.subset) {
    // `toMatchObject` looks properties up through the prototype chain, so `{ name: "TypeError" }`
    // matches an error.
    return ownKeys(expected).every(
      (key) => key in actual && recurse(actualRecord[key], expectedRecord[key]),
    );
  }
  const relevant = (
    object: object,
    record: Record<string | symbol, unknown>,
  ): (string | symbol)[] =>
    ownKeys(object).filter((key) => options.strict || record[key] !== undefined);
  const actualKeys = relevant(actual, actualRecord);
  const expectedKeys = relevant(expected, expectedRecord);
  if (actualKeys.length !== expectedKeys.length) {
    return false;
  }
  return expectedKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(actual, key) &&
      recurse(actualRecord[key], expectedRecord[key]),
  );
}

/** `expect.stringMatching(pattern)`. */
export class StringMatching extends AsymmetricMatcher {
  readonly #pattern: RegExp;

  /**
   * @param pattern - A regular expression, or a string to build one from.
   */
  constructor(pattern: RegExp | string) {
    super();
    this.#pattern = typeof pattern === "string" ? new RegExp(pattern) : pattern;
  }

  matches(actual: unknown): boolean {
    return typeof actual === "string" && this.#pattern.test(actual);
  }

  describe(): string {
    return `StringMatching ${String(this.#pattern)}`;
  }
}

/** `expect.stringContaining(text)`. */
export class StringContaining extends AsymmetricMatcher {
  readonly #text: string;

  /**
   * @param text - The substring.
   */
  constructor(text: string) {
    super();
    this.#text = text;
  }

  matches(actual: unknown): boolean {
    return typeof actual === "string" && actual.includes(this.#text);
  }

  describe(): string {
    return `StringContaining ${JSON.stringify(this.#text)}`;
  }
}

/** `expect.any(Class)`. */
export class AnyOf extends AsymmetricMatcher {
  readonly #type: unknown;

  /**
   * @param type - A constructor such as `String` or `Uint8Array`.
   */
  constructor(type: unknown) {
    super();
    this.#type = type;
  }

  matches(actual: unknown): boolean {
    switch (this.#type) {
      case String:
        return typeof actual === "string" || actual instanceof String;
      case Number:
        return typeof actual === "number" || actual instanceof Number;
      case Boolean:
        return typeof actual === "boolean" || actual instanceof Boolean;
      case BigInt:
        return typeof actual === "bigint";
      case Symbol:
        return typeof actual === "symbol";
      case Function:
        return typeof actual === "function";
      case Object:
        return typeof actual === "object" && actual !== null;
      default:
        return typeof this.#type === "function" && actual instanceof this.#type;
    }
  }

  describe(): string {
    const name = (this.#type as { name?: string } | null)?.name;
    return `Any<${name ?? format(this.#type)}>`;
  }
}

/** `expect.anything()`. */
export class Anything extends AsymmetricMatcher {
  matches(actual: unknown): boolean {
    return actual !== null && actual !== undefined;
  }

  describe(): string {
    return "Anything";
  }
}

/** `expect.objectContaining(object)`. */
export class ObjectContaining extends AsymmetricMatcher {
  readonly #expected: object;

  /**
   * @param expected - The properties to look for.
   */
  constructor(expected: object) {
    super();
    this.#expected = expected;
  }

  matches(actual: unknown): boolean {
    return (
      typeof actual === "object" &&
      actual !== null &&
      equals(actual, this.#expected, { strict: false, subset: true })
    );
  }

  describe(): string {
    return `ObjectContaining ${format(this.#expected)}`;
  }
}

/** `expect.arrayContaining(array)`. */
export class ArrayContaining extends AsymmetricMatcher {
  readonly #expected: unknown[];

  /**
   * @param expected - The elements to look for.
   */
  constructor(expected: unknown[]) {
    super();
    this.#expected = expected;
  }

  matches(actual: unknown): boolean {
    return (
      Array.isArray(actual) &&
      this.#expected.every((item) =>
        actual.some((candidate) => equals(candidate, item, { strict: false, subset: false })),
      )
    );
  }

  describe(): string {
    return `ArrayContaining ${format(this.#expected)}`;
  }
}
