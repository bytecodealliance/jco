/**
 * A compact pretty-printer for assertion messages, in the spirit of vitest's `stringify`.
 */

/** A matcher like `expect.stringMatching(…)` that can stand in for a value. */
export abstract class AsymmetricMatcher {
  /**
   * Whether `actual` matches.
   *
   * @param actual - The value being compared.
   * @returns Whether it matches.
   */
  abstract matches(actual: unknown): boolean;

  /**
   * How the matcher is printed.
   *
   * @returns Its description.
   */
  abstract describe(): string;
}

/** How deep nested values are printed before being elided. */
const MAX_DEPTH = 4;

/** How many entries of an array, object, map or set are printed before being elided. */
const MAX_ENTRIES = 30;

/**
 * Print a value for an assertion message.
 *
 * @param value - Any value.
 * @returns Its description.
 */
export function format(value: unknown): string {
  return formatValue(value, 0, []);
}

/**
 * The name of an object's constructor, or `"Object"`.
 *
 * @param value - The object.
 * @returns The name.
 */
function constructorName(value: object): string {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null) {
    return "Object";
  }
  const ctor = (proto as { constructor?: { name?: unknown } }).constructor;
  return typeof ctor?.name === "string" && ctor.name !== "" ? ctor.name : "Object";
}

/**
 * Print a list of entries with a prefix, eliding past `MAX_ENTRIES`.
 *
 * @param prefix - Printed before the brackets, for example `"Map "`.
 * @param open - The opening bracket.
 * @param close - The closing bracket.
 * @param entries - The printed entries.
 * @param total - How many entries there are in all.
 * @returns The printed list.
 */
function list(
  prefix: string,
  open: string,
  close: string,
  entries: string[],
  total: number,
): string {
  const shown = total > entries.length ? [...entries, `… ${total - entries.length} more`] : entries;
  return shown.length === 0
    ? `${prefix}${open}${close}`
    : `${prefix}${open} ${shown.join(", ")} ${close}`;
}

/**
 * Print one value.
 *
 * @param value - The value.
 * @param depth - Current nesting depth.
 * @param seen - Objects being printed, to detect cycles.
 * @returns Its description.
 */
function formatValue(value: unknown, depth: number, seen: object[]): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Object.is(value, -0) ? "-0" : String(value);
    case "bigint":
      return `${value}n`;
    case "symbol":
      return value.toString();
    case "undefined":
      return "undefined";
    case "boolean":
      return String(value);
    case "function":
      return `[Function ${value.name || "anonymous"}]`;
    default:
      break;
  }
  if (value === null) {
    return "null";
  }

  if (value instanceof AsymmetricMatcher) {
    return value.describe();
  }
  const object = value as object;
  if (seen.includes(object)) {
    return "[Circular]";
  }
  const name = constructorName(object);
  if (value instanceof Error) {
    return `[${value.name}: ${value.message}]`;
  }
  if (value instanceof Date) {
    return `Date(${Number.isNaN(value.getTime()) ? "Invalid" : value.toISOString()})`;
  }
  if (value instanceof RegExp) {
    return String(value);
  }
  if (depth >= MAX_DEPTH) {
    return `[${name}]`;
  }

  const inner = [...seen, object];
  const item = (entry: unknown): string => formatValue(entry, depth + 1, inner);
  if (Array.isArray(value)) {
    return list("", "[", "]", value.slice(0, MAX_ENTRIES).map(item), value.length);
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const elements = Array.from(value as unknown as ArrayLike<number | bigint>);
    return list(`${name} `, "[", "]", elements.slice(0, MAX_ENTRIES).map(item), elements.length);
  }
  if (value instanceof ArrayBuffer) {
    const bytes = Array.from(new Uint8Array(value));
    return list("ArrayBuffer ", "[", "]", bytes.slice(0, MAX_ENTRIES).map(item), bytes.length);
  }
  if (value instanceof Map) {
    const entries = [...value]
      .slice(0, MAX_ENTRIES)
      .map(([key, entry]) => `${item(key)} => ${item(entry)}`);
    return list("Map ", "{", "}", entries, value.size);
  }
  if (value instanceof Set) {
    return list("Set ", "{", "}", [...value].slice(0, MAX_ENTRIES).map(item), value.size);
  }

  const keys: (string | symbol)[] = [
    ...Object.keys(object),
    ...Object.getOwnPropertySymbols(object).filter((key) =>
      Object.prototype.propertyIsEnumerable.call(object, key),
    ),
  ];
  const entries = keys.slice(0, MAX_ENTRIES).map((key) => {
    const label =
      typeof key === "symbol"
        ? `[${key.toString()}]`
        : /^[A-Za-z_$][\w$]*$/.test(key)
          ? key
          : JSON.stringify(key);
    return `${label}: ${item((object as Record<string | symbol, unknown>)[key])}`;
  });
  return list(name === "Object" ? "" : `${name} `, "{", "}", entries, keys.length);
}
