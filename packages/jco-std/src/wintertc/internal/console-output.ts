/**
 * Line output shared by `console` and the exception reporter: group indentation, UTF-8 encoding,
 * writes to stdout or stderr (`./output.ts`), and the object formatting both use.
 */
import { writeOutput } from "./output.js";
import type { OutputTarget } from "./output.js";
import { utf8Encode } from "./utf8.js";

/** Indentation added per `console.group()` level. */
const INDENT = "  ";

/** How many levels of nested objects `inspect` expands by default. */
export const DEFAULT_INSPECT_DEPTH = 2;

/** The most elements, entries or properties `inspect` shows for one object. */
const MAX_ITEMS = 100;

/** The widest a formatted object may be before its members go on separate lines. */
const LINE_WIDTH = 72;

let groupDepth = 0;

/**
 * The current group nesting depth.
 *
 * @returns The number of open groups.
 */
export function getGroupDepth(): number {
  return groupDepth;
}

/**
 * Change the group nesting depth.
 *
 * @param depth - The new depth; negative values become 0.
 */
export function setGroupDepth(depth: number): void {
  groupDepth = depth < 0 ? 0 : depth;
}

/**
 * Write one line of console output, indented by the group depth.
 *
 * @param target - `"stdout"` or `"stderr"`.
 * @param text - The text, possibly spanning several lines.
 */
export function writeLine(target: OutputTarget, text: string): void {
  let indent = "";
  for (let i = 0; i < groupDepth; i++) {
    indent += INDENT;
  }
  const body = indent === "" ? text : indent + text.split("\n").join("\n" + indent);
  writeOutput(target, utf8Encode(body + "\n"));
}

/** The most nested `cause`s `describeError` shows, which also ends a cycle of them. */
const MAX_CAUSES = 8;

/**
 * `name: message` for an error, without running code that might throw.
 *
 * @param error - The error.
 * @returns The heading line.
 */
function errorHead(error: Error): string {
  try {
    return String(error);
  } catch {
    return "Error";
  }
}

/**
 * Describe an error the way engines print it: its stack when available, otherwise `name: message`,
 * followed by its `cause`, if any.
 *
 * @param error - The error.
 * @param causes - How many nested causes to show.
 * @returns The description.
 * @throws Whatever a `stack` or `cause` accessor throws.
 */
export function describeError(error: Error, causes: number = MAX_CAUSES): string {
  const stack = error.stack;
  let text = errorHead(error);
  if (typeof stack === "string" && stack !== "") {
    // V8 stacks start with the `name: message` line; other engines list frames only.
    text = stack.startsWith(text) ? stack : text + "\n" + stack.trimEnd();
  }
  if (causes > 0 && Object.prototype.hasOwnProperty.call(error, "cause")) {
    const cause = error.cause;
    text +=
      "\n[cause]: " + (cause instanceof Error ? describeError(cause, causes - 1) : String(cause));
  }
  return text;
}

/**
 * Format a value for console output, as the Console standard's "generic JavaScript object
 * formatting" and "optimally useful formatting" leave to the implementation. Getters are shown,
 * never called; nested objects beyond `depth` levels are abbreviated; circular references print
 * as `[Circular]`.
 *
 * @param value - The value.
 * @param depth - How many levels of nested objects to expand below `value`; `Infinity` for all.
 * @param top - Whether `value` is a logged value itself, so strings print without quotes and
 *   errors with their stack.
 * @returns The text.
 */
export function inspect(value: unknown, depth: number, top: boolean): string {
  return new Inspector(depth).format(value, 0, top);
}

/**
 * Quote a string as a single-quoted JavaScript literal.
 *
 * @param text - The string.
 * @returns The literal.
 */
function quote(text: string): string {
  let out = "'";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charAt(i);
    if (unit === "'") {
      out += "\\'";
    } else if (unit === "\\") {
      out += "\\\\";
    } else if (unit === "\n") {
      out += "\\n";
    } else if (unit === "\r") {
      out += "\\r";
    } else if (unit === "\t") {
      out += "\\t";
    } else {
      out += unit;
    }
  }
  return out + "'";
}

/**
 * Format a property key: identifiers bare, other strings quoted, symbols in brackets.
 *
 * @param key - The key.
 * @returns The text.
 */
function formatKey(key: string | symbol): string {
  if (typeof key === "symbol") {
    return "[" + key.toString() + "]";
  }
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : quote(key);
}

/**
 * The name of an object's constructor, found on its prototype chain.
 *
 * @param object - The object.
 * @returns The name, `null` for an object without a prototype, or `""` when there is none.
 */
function constructorName(object: object): string | null {
  let proto: object | null = Object.getPrototypeOf(object);
  if (proto === null) {
    return null;
  }
  while (proto !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, "constructor");
    const constructor: unknown = descriptor === undefined ? undefined : descriptor.value;
    if (typeof constructor === "function") {
      const name: unknown = constructor.name;
      if (typeof name === "string" && name !== "") {
        return name;
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return "";
}

/**
 * The prefix naming an object's type: its constructor name and any different `Symbol.toStringTag`.
 *
 * @param object - The object.
 * @param fallback - The name to omit (`"Object"` for plain objects, `"Array"` for arrays).
 * @returns The prefix followed by a space, or `""`.
 */
function typePrefix(object: object, fallback: string): string {
  const name = constructorName(object);
  const tagDescriptor = Object.getOwnPropertyDescriptor(object, Symbol.toStringTag);
  let tag: unknown = tagDescriptor === undefined ? undefined : tagDescriptor.value;
  if (tagDescriptor === undefined) {
    // An inherited tag is read only when it is a data property, so no getter runs.
    let proto: object | null = Object.getPrototypeOf(object);
    while (proto !== null && tag === undefined) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag);
      if (descriptor !== undefined) {
        tag = descriptor.value;
      }
      proto = Object.getPrototypeOf(proto);
    }
  }
  const tagText = typeof tag === "string" && tag !== "" && tag !== name ? ` [${tag}]` : "";
  if (name === null) {
    return `[${fallback}: null prototype]${tagText} `;
  }
  if (name === fallback && tagText === "") {
    return "";
  }
  return (name === "" ? fallback : name) + tagText + " ";
}

/**
 * Format a function as `[Function: name]` or `[class Name]`.
 *
 * @param fn - The function.
 * @returns The text.
 */
function formatFunction(fn: object): string {
  let source = "";
  try {
    source = Function.prototype.toString.call(fn);
  } catch {
    source = "";
  }
  const name: unknown = Reflect.get(fn, "name");
  const named = typeof name === "string" && name !== "";
  if (source.startsWith("class")) {
    return named ? `[class ${name}]` : "[class (anonymous)]";
  }
  return named ? `[Function: ${name}]` : "[Function (anonymous)]";
}

/** One `inspect` call: the depth limit and the objects being formatted, for cycle detection. */
class Inspector {
  readonly depth: number;
  readonly seen: object[] = [];

  /** @param depth - How many levels of nested objects to expand. */
  constructor(depth: number) {
    this.depth = depth;
  }

  /**
   * Format any value.
   *
   * @param value - The value.
   * @param level - The nesting level of `value`.
   * @param top - Whether `value` is a logged value itself.
   * @returns The text.
   */
  format(value: unknown, level: number, top: boolean): string {
    if (typeof value === "string") {
      return top ? value : quote(value);
    }
    if (typeof value === "number") {
      return Object.is(value, -0) ? "-0" : String(value);
    }
    if (typeof value === "bigint") {
      return String(value) + "n";
    }
    if (typeof value === "symbol") {
      return value.toString();
    }
    if ((typeof value !== "object" && typeof value !== "function") || value === null) {
      return String(value);
    }
    if (this.seen.indexOf(value) >= 0) {
      return "[Circular]";
    }

    this.seen.push(value);
    try {
      if (typeof value === "function") {
        return formatFunction(value);
      }
      if (value instanceof Error) {
        return top ? describeError(value) : `[${errorHead(value)}]`;
      }
      return this.formatObject(value, level);
    } catch {
      // An accessor or proxy trap threw.
      return typeof value === "function" ? "[Function]" : "[Object]";
    } finally {
      this.seen.pop();
    }
  }

  /**
   * Format an object that is not an error.
   *
   * @param object - The object.
   * @param level - Its nesting level.
   * @returns The text.
   */
  formatObject(object: object, level: number): string {
    if (object instanceof Date) {
      return Number.isNaN(object.getTime()) ? "Invalid Date" : object.toISOString();
    }
    if (object instanceof RegExp) {
      return String(object);
    }
    if (object instanceof Number) {
      return `[Number: ${this.format(object.valueOf(), level, false)}]`;
    }
    if (object instanceof String) {
      return `[String: ${quote(object.valueOf())}]`;
    }
    if (object instanceof Boolean) {
      return `[Boolean: ${String(object.valueOf())}]`;
    }
    if (object instanceof BigInt) {
      return `[BigInt: ${String(object.valueOf())}n]`;
    }
    if (object instanceof Symbol) {
      return `[Symbol: ${object.valueOf().toString()}]`;
    }
    if (object instanceof Promise) {
      return typePrefix(object, "Promise") + "{ <state unknown> }";
    }
    if (object instanceof WeakMap) {
      return "WeakMap { <items unknown> }";
    }
    if (object instanceof WeakSet) {
      return "WeakSet { <items unknown> }";
    }
    if (object instanceof ArrayBuffer) {
      return `ArrayBuffer { byteLength: ${object.byteLength} }`;
    }
    if (object instanceof DataView) {
      return `DataView { byteLength: ${object.byteLength}, byteOffset: ${object.byteOffset} }`;
    }

    const expand = level <= this.depth;
    if (Array.isArray(object)) {
      if (!expand) {
        return "[Array]";
      }
      return this.wrap(
        typePrefix(object, "Array"),
        "[",
        "]",
        this.arrayItems(object, level),
        level,
      );
    }
    if (ArrayBuffer.isView(object)) {
      // Every view but `DataView` is a typed array.
      const array = object as ArrayBufferView & ArrayLike<number | bigint>;
      const name = constructorName(array) ?? "TypedArray";
      if (!expand) {
        return `[${name}]`;
      }
      return this.wrap(`${name}(${array.length}) `, "[", "]", this.typedItems(array, level), level);
    }
    if (object instanceof Map) {
      if (!expand) {
        return "[Map]";
      }
      const items: string[] = [];
      for (const [key, entry] of object) {
        if (items.length >= MAX_ITEMS) {
          break;
        }
        items.push(
          this.format(key, level + 1, false) + " => " + this.format(entry, level + 1, false),
        );
      }
      if (object.size > MAX_ITEMS) {
        items.push(`... ${object.size - MAX_ITEMS} more items`);
      }
      return this.wrap(`Map(${object.size}) `, "{", "}", items, level);
    }
    if (object instanceof Set) {
      if (!expand) {
        return "[Set]";
      }
      const items: string[] = [];
      for (const entry of object) {
        if (items.length >= MAX_ITEMS) {
          break;
        }
        items.push(this.format(entry, level + 1, false));
      }
      if (object.size > MAX_ITEMS) {
        items.push(`... ${object.size - MAX_ITEMS} more items`);
      }
      return this.wrap(`Set(${object.size}) `, "{", "}", items, level);
    }

    const prefix = typePrefix(object, "Object");
    if (!expand) {
      return `[${prefix === "" ? "Object" : prefix.trim()}]`;
    }
    return this.wrap(prefix, "{", "}", this.properties(object, level), level);
  }

  /**
   * The elements of an array, holes summarized, at most `MAX_ITEMS` slots.
   *
   * @param array - The array.
   * @param level - Its nesting level.
   * @returns The formatted elements.
   */
  arrayItems(array: unknown[], level: number): string[] {
    const items: string[] = [];
    const shown = Math.min(array.length, MAX_ITEMS);
    let holes = 0;
    for (let i = 0; i < shown; i++) {
      if (!Object.prototype.hasOwnProperty.call(array, i)) {
        holes++;
        continue;
      }
      if (holes > 0) {
        items.push(`<${holes} empty item${holes === 1 ? "" : "s"}>`);
      }
      holes = 0;
      items.push(this.format(array[i], level + 1, false));
    }
    if (holes > 0) {
      items.push(`<${holes} empty item${holes === 1 ? "" : "s"}>`);
    }
    if (array.length > MAX_ITEMS) {
      items.push(`... ${array.length - MAX_ITEMS} more items`);
    }
    return items;
  }

  /**
   * The elements of a typed array, at most `MAX_ITEMS`.
   *
   * @param array - The typed array.
   * @param level - Its nesting level.
   * @returns The formatted elements.
   */
  typedItems(array: ArrayLike<number | bigint>, level: number): string[] {
    const items: string[] = [];
    const shown = Math.min(array.length, MAX_ITEMS);
    for (let i = 0; i < shown; i++) {
      items.push(this.format(array[i], level + 1, false));
    }
    if (array.length > MAX_ITEMS) {
      items.push(`... ${array.length - MAX_ITEMS} more items`);
    }
    return items;
  }

  /**
   * The own enumerable properties of an object, string keys then symbols. Accessors are shown as
   * `[Getter]`, `[Setter]` or `[Getter/Setter]` without being called.
   *
   * @param object - The object.
   * @param level - Its nesting level.
   * @returns The formatted `key: value` entries.
   */
  properties(object: object, level: number): string[] {
    const keys: (string | symbol)[] = Object.keys(object);
    const symbols = Object.getOwnPropertySymbols(object);
    for (let i = 0; i < symbols.length; i++) {
      const symbol = symbols[i];
      if (symbol !== undefined && Object.prototype.propertyIsEnumerable.call(object, symbol)) {
        keys.push(symbol);
      }
    }

    const items: string[] = [];
    const shown = Math.min(keys.length, MAX_ITEMS);
    for (let i = 0; i < shown; i++) {
      const key = keys[i];
      if (key === undefined) {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (descriptor === undefined) {
        continue;
      }
      let text: string;
      if (descriptor.get !== undefined) {
        text = descriptor.set !== undefined ? "[Getter/Setter]" : "[Getter]";
      } else if (descriptor.set !== undefined) {
        text = "[Setter]";
      } else {
        text = this.format(descriptor.value, level + 1, false);
      }
      items.push(formatKey(key) + ": " + text);
    }
    if (keys.length > MAX_ITEMS) {
      items.push(`... ${keys.length - MAX_ITEMS} more properties`);
    }
    return items;
  }

  /**
   * Join formatted members inside brackets: on one line when it fits, otherwise one per line.
   *
   * @param prefix - Text before the opening bracket, such as `"Map(2) "`.
   * @param open - The opening bracket.
   * @param close - The closing bracket.
   * @param items - The formatted members.
   * @param level - The nesting level, for indentation.
   * @returns The text.
   */
  wrap(prefix: string, open: string, close: string, items: string[], level: number): string {
    if (items.length === 0) {
      return prefix + open + close;
    }
    const single = prefix + open + " " + items.join(", ") + " " + close;
    const fits = single.length + level * INDENT.length <= LINE_WIDTH && single.indexOf("\n") < 0;
    if (fits) {
      return single;
    }
    let indent = "";
    for (let i = 0; i <= level; i++) {
      indent += INDENT;
    }
    return (
      prefix +
      open +
      "\n" +
      indent +
      items.join(",\n" + indent) +
      "\n" +
      indent.slice(INDENT.length) +
      close
    );
  }
}
