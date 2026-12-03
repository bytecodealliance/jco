/**
 * `Headers` (WHATWG Fetch standard): a header list with guards, validation, the "sort and combine"
 * view used for iteration, and `getSetCookie()`.
 *
 * Spec deviations:
 * - The iterators returned by `keys()`, `values()`, `entries()` and `[Symbol.iterator]()` are
 *   generator objects, not objects with the WebIDL "Headers Iterator" prototype. They iterate the
 *   live sorted and combined view, as specified.
 * - `Symbol.toStringTag` is an accessor on the prototype rather than a data property.
 * - Forbidden request-header names and forbidden response-header names (`Set-Cookie`) are not
 *   filtered by the `request` and `response` guards, and there is no `request-no-cors` guard: like
 *   other server-side runtimes, this implementation has no CORS model or ambient credentials to
 *   protect, and dropping `Set-Cookie` from responses would make server responses unusable. The
 *   `immutable` guard is enforced. Name and value validation is as specified.
 */

import { toDOMString } from "./internal/utf8.js";
import { collectIterable, isObject, iteratorMethod } from "./internal/webidl.js";

/** Who may change a `Headers` object. `none` and `request`/`response` all allow changes. */
export type HeadersGuard = "immutable" | "request" | "response" | "none";

/**
 * What a `Headers` constructor accepts: the WebIDL union
 * `(sequence<sequence<ByteString>> or record<ByteString, ByteString>)`. Any iterable of pairs is a
 * sequence, including another `Headers`.
 */
export type HeadersInit = Iterable<Iterable<string>> | Record<string, string>;

/** One header: the name as given, its lowercase form, and the value. */
export class HeaderEntry {
  name: string;
  lowerName: string;
  value: string;

  constructor(name: string, lowerName: string, value: string) {
    this.name = name;
    this.lowerName = lowerName;
    this.value = value;
  }
}

/**
 * Whether `code` is an HTTP token code point (RFC 9110 `tchar`).
 *
 * @param code - A UTF-16 code unit.
 * @returns `true` for a token character.
 */
function isTokenCode(code: number): boolean {
  if (code >= 0x30 && code <= 0x39) {
    return true;
  }
  if (code >= 0x41 && code <= 0x5a) {
    return true;
  }
  if (code >= 0x61 && code <= 0x7a) {
    return true;
  }
  // ! # $ % & ' * + - . ^ _ ` | ~
  return (
    code === 0x21 ||
    (code >= 0x23 && code <= 0x27) ||
    code === 0x2a ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x2e ||
    code === 0x5e ||
    code === 0x5f ||
    code === 0x60 ||
    code === 0x7c ||
    code === 0x7e
  );
}

/**
 * Whether `input` is a non-empty HTTP token (a valid header name or method).
 *
 * @param input - The string.
 * @returns `true` if every character is a token character.
 */
export function isHttpToken(input: string): boolean {
  if (input.length === 0) {
    return false;
  }
  for (let i = 0; i < input.length; i++) {
    if (!isTokenCode(input.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

/**
 * Whether `code` is HTTP whitespace (tab, LF, CR or space).
 *
 * @param code - A UTF-16 code unit.
 * @returns `true` for HTTP whitespace.
 */
export function isHttpWhitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0d || code === 0x20;
}

/**
 * Strip leading and trailing HTTP whitespace.
 *
 * @param input - The string.
 * @returns The trimmed string.
 */
export function trimHttpWhitespace(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && isHttpWhitespace(input.charCodeAt(start))) {
    start++;
  }
  while (end > start && isHttpWhitespace(input.charCodeAt(end - 1))) {
    end--;
  }
  return input.substring(start, end);
}

/**
 * Lowercase the ASCII letters of a string, leaving everything else (a "byte-lowercase").
 *
 * @param input - The string.
 * @returns The lowercased string.
 */
export function asciiLowercase(input: string): string {
  let out = "";
  let changed = false;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return input;
  }
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    out += code >= 0x41 && code <= 0x5a ? String.fromCodePoint(code + 0x20) : input.charAt(i);
  }
  return out;
}

/**
 * Convert to a WebIDL `ByteString`, which throws for code units above 0xFF.
 *
 * @param value - Any value; it's converted with `ToString`.
 * @param what - What the string is, for the error message.
 * @returns The string.
 * @throws TypeError for a symbol, or if a code unit is above 0xFF.
 */
function toByteString(value: unknown, what: string): string {
  const input = toDOMString(value);
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) > 0xff) {
      throw new TypeError(`${what} contains a character outside Latin-1: ${input}`);
    }
  }
  return input;
}

/**
 * Validate and convert a header name.
 *
 * @param name - The name.
 * @returns The name.
 * @throws TypeError if it isn't a valid header name.
 */
function validName(name: string): string {
  const text = toByteString(name, "Header name");
  if (!isHttpToken(text)) {
    throw new TypeError(`Invalid header name: "${text}"`);
  }
  return text;
}

/**
 * Normalize (trim HTTP whitespace) and validate a header value.
 *
 * @param value - The value.
 * @returns The normalized value.
 * @throws TypeError if it contains NUL, CR or LF, or a character above 0xFF.
 */
function validValue(value: string): string {
  const text = trimHttpWhitespace(toByteString(value, "Header value"));
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x00 || code === 0x0a || code === 0x0d) {
      throw new TypeError(`Invalid header value: "${text}"`);
    }
  }
  return text;
}

/** HTTP header fields, as an ordered list of name-value pairs. Names are case-insensitive. */
export class Headers {
  private list: HeaderEntry[] = [];
  private guard: HeadersGuard = "none";
  /** The sorted and combined view, cached until the list changes. */
  private sorted: HeaderEntry[] | null = null;

  /**
   * Create a header list.
   *
   * @param init - An iterable of name-value pairs (another `Headers` included) or a record of
   *   names to values.
   * @throws TypeError if `init` is not an object, a pair doesn't have exactly two items, or a name
   *   or value is invalid.
   */
  constructor(init?: HeadersInit) {
    if (init !== undefined) {
      fillHeaders(this, init);
    }
  }

  /**
   * Add a value to a header, keeping any existing values.
   *
   * @param name - The header name.
   * @param value - The value.
   * @throws TypeError if the name or value is invalid, or the headers are immutable.
   */
  append(name: string, value: string): void {
    const key = validName(name);
    const text = validValue(value);
    this.checkMutable();
    this.appendUnchecked(key, text);
  }

  /**
   * Remove every value of a header.
   *
   * @param name - The header name.
   * @throws TypeError if the name is invalid, or the headers are immutable.
   */
  delete(name: string): void {
    const lower = asciiLowercase(validName(name));
    this.checkMutable();
    this.removeAll(lower);
  }

  /**
   * The values of a header, joined with `", "`.
   *
   * @param name - The header name.
   * @returns The combined value, or `null` if the header is absent.
   * @throws TypeError if the name is invalid.
   */
  get(name: string): string | null {
    return this.getCombined(asciiLowercase(validName(name)));
  }

  /**
   * The values of every `Set-Cookie` header, uncombined.
   *
   * @returns The values, in order.
   */
  getSetCookie(): string[] {
    const values: string[] = [];
    for (const entry of this.list) {
      if (entry.lowerName === "set-cookie") {
        values.push(entry.value);
      }
    }
    return values;
  }

  /**
   * Whether a header is present.
   *
   * @param name - The header name.
   * @returns `true` if it has at least one value.
   * @throws TypeError if the name is invalid.
   */
  has(name: string): boolean {
    const lower = asciiLowercase(validName(name));
    for (const entry of this.list) {
      if (entry.lowerName === lower) {
        return true;
      }
    }
    return false;
  }

  /**
   * Replace every value of a header with one value.
   *
   * @param name - The header name.
   * @param value - The value.
   * @throws TypeError if the name or value is invalid, or the headers are immutable.
   */
  set(name: string, value: string): void {
    const key = validName(name);
    const text = validValue(value);
    this.checkMutable();
    this.setUnchecked(key, text);
  }

  /**
   * Call `callback` for each header in the sorted and combined view: names lowercased and sorted,
   * values of the same name joined with `", "`, except `Set-Cookie`, which appears once per value.
   * Changes during the walk are reflected.
   *
   * @param callback - Called with the value, the lowercase name and this object.
   * @param thisArg - The `this` value for `callback`.
   * @throws TypeError if `callback` is not callable.
   */
  forEach(
    callback: (value: string, name: string, parent: Headers) => void,
    thisArg?: unknown,
  ): void {
    if (typeof callback !== "function") {
      throw new TypeError("Headers.forEach callback must be a function");
    }
    let i = 0;
    for (;;) {
      const entries = this.sortedAndCombined();
      const entry = entries[i];
      if (entry === undefined) {
        return;
      }
      Reflect.apply(callback, thisArg, [entry.value, entry.name, this]);
      i++;
    }
  }

  /**
   * The `[name, value]` pairs of the sorted and combined view (see {@link Headers.forEach}).
   *
   * @returns An iterator over the live view.
   */
  entries(): IterableIterator<[string, string]> {
    return this.iterate((name: string, value: string): [string, string] => [name, value]);
  }

  /**
   * The lowercase names of the sorted and combined view; `set-cookie` repeats once per value.
   *
   * @returns An iterator over the live view.
   */
  keys(): IterableIterator<string> {
    return this.iterate((name: string): string => name);
  }

  /**
   * The values of the sorted and combined view.
   *
   * @returns An iterator over the live view.
   */
  values(): IterableIterator<string> {
    return this.iterate((name: string, value: string): string => value);
  }

  /**
   * The same as {@link Headers.entries}.
   *
   * @returns An iterator over the live view.
   */
  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }

  /** `"Headers"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "Headers";
  }

  /**
   * Walk the sorted and combined view by index, recomputing it at every step so changes made
   * during iteration are reflected (WebIDL pair iterator semantics).
   *
   * @param select - Builds the yielded value from a name and value.
   * @returns The iterator.
   */
  private *iterate<T>(
    select: (name: string, value: string) => T,
  ): Generator<T, undefined, unknown> {
    for (let i = 0; ; i++) {
      const entry = this.sortedAndCombined()[i];
      if (entry === undefined) {
        return undefined;
      }
      yield select(entry.name, entry.value);
    }
  }

  /** Throw if the guard forbids changes. */
  private checkMutable(): void {
    if (this.guard === "immutable") {
      throw new TypeError("Headers are immutable");
    }
  }

  /**
   * Append without validation (the name and value are already valid).
   *
   * @param name - The header name.
   * @param value - The normalized value.
   */
  private appendUnchecked(name: string, value: string): void {
    const lower = asciiLowercase(name);
    // A name already in the list keeps the casing of its first occurrence.
    let stored = name;
    for (const entry of this.list) {
      if (entry.lowerName === lower) {
        stored = entry.name;
        break;
      }
    }
    this.list.push(new HeaderEntry(stored, lower, value));
    this.sorted = null;
  }

  /**
   * Set without validation: replace the first entry with this name and drop the rest.
   *
   * @param name - The header name.
   * @param value - The normalized value.
   */
  private setUnchecked(name: string, value: string): void {
    const lower = asciiLowercase(name);
    const next: HeaderEntry[] = [];
    let found = false;
    for (const entry of this.list) {
      if (entry.lowerName !== lower) {
        next.push(entry);
      } else if (!found) {
        found = true;
        next.push(new HeaderEntry(entry.name, lower, value));
      }
    }
    if (!found) {
      next.push(new HeaderEntry(name, lower, value));
    }
    this.list = next;
    this.sorted = null;
  }

  /**
   * Remove every entry with this lowercase name.
   *
   * @param lower - The lowercase header name.
   */
  private removeAll(lower: string): void {
    this.list = this.list.filter((entry) => entry.lowerName !== lower);
    this.sorted = null;
  }

  /**
   * The combined value for a lowercase name.
   *
   * @param lower - The lowercase header name.
   * @returns The values joined with `", "`, or `null`.
   */
  private getCombined(lower: string): string | null {
    let out: string | null = null;
    for (const entry of this.list) {
      if (entry.lowerName !== lower) {
        continue;
      }
      out = out === null ? entry.value : out + ", " + entry.value;
    }
    return out;
  }

  /**
   * The "sort and combine" view of the list.
   *
   * @returns Entries with lowercase names, sorted, one per name except `set-cookie`.
   */
  private sortedAndCombined(): HeaderEntry[] {
    if (this.sorted !== null) {
      return this.sorted;
    }

    const names: string[] = [];
    for (const entry of this.list) {
      if (names.indexOf(entry.lowerName) < 0) {
        names.push(entry.lowerName);
      }
    }
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const out: HeaderEntry[] = [];
    for (const name of names) {
      if (name === "set-cookie") {
        for (const entry of this.list) {
          if (entry.lowerName === name) {
            out.push(new HeaderEntry(name, name, entry.value));
          }
        }
      } else {
        out.push(new HeaderEntry(name, name, this.getCombined(name) ?? ""));
      }
    }
    this.sorted = out;
    return out;
  }
}

/**
 * Convert a `HeadersInit` as WebIDL does: an object with an `@@iterator` method is a
 * `sequence<sequence<ByteString>>`, any other object a `record<ByteString, ByteString>` (its own
 * enumerable properties in property order; keys equal after conversion keep the first one's
 * place and the last one's value).
 *
 * @param init - The init value.
 * @returns The converted pairs; their lengths aren't checked yet.
 * @throws TypeError if `init` is not an object, an item isn't an iterable, a key is a symbol, or a
 *   string has a code unit above 0xFF.
 */
function convertHeadersInit(init: unknown): string[][] {
  if (!isObject(init)) {
    throw new TypeError("Headers init must be an iterable of pairs or a record");
  }

  const method = iteratorMethod(init);
  if (method !== undefined) {
    return collectIterable(method, (item: unknown): string[] => {
      const itemMethod = isObject(item) ? iteratorMethod(item) : undefined;
      if (itemMethod === undefined) {
        throw new TypeError("Each header pair must be an iterable");
      }
      return collectIterable(itemMethod, (part: unknown): string =>
        toByteString(part, "Header pair item"),
      );
    });
  }

  const record = new Map<string, string>();
  for (const key of Reflect.ownKeys(init)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(init, key);
    if (descriptor === undefined || descriptor.enumerable !== true) {
      continue;
    }
    const name = toByteString(key, "Header name");
    record.set(name, toByteString(Reflect.get(init, key), "Header value"));
  }
  const pairs: string[][] = [];
  for (const [name, value] of record) {
    pairs.push([name, value]);
  }
  return pairs;
}

/**
 * Fill a `Headers` object from an init value (the spec's "fill" algorithm). Internal.
 *
 * @param headers - The object to add to.
 * @param init - The pairs or record; another `Headers` is iterated like any other iterable.
 * @throws TypeError on an invalid init, pair, name or value, or if `headers` is immutable.
 */
export function fillHeaders(headers: Headers, init: HeadersInit): void {
  for (const pair of convertHeadersInit(init)) {
    if (pair.length !== 2) {
      throw new TypeError("Each header pair must have exactly two items");
    }
    headers.append(pair[0] ?? "", pair[1] ?? "");
  }
}

/**
 * Set a `Headers` object's guard. Internal: `Request` and `Response` use it.
 *
 * @param headers - The headers.
 * @param guard - The new guard.
 */
export function setHeadersGuard(headers: Headers, guard: HeadersGuard): void {
  headers["guard"] = guard;
}

/**
 * A `Headers` object's guard. Internal.
 *
 * @param headers - The headers.
 * @returns The guard.
 */
export function headersGuard(headers: Headers): HeadersGuard {
  return headers["guard"];
}

/**
 * The header list as name-value pairs, in list order with names as stored. Internal: used to
 * hand headers to the host and to copy them.
 *
 * @param headers - The headers.
 * @returns A new array of `[name, value]` pairs.
 */
export function headerListPairs(headers: Headers): string[][] {
  const out: string[][] = [];
  for (const entry of headers["list"]) {
    out.push([entry.name, entry.value]);
  }
  return out;
}

/**
 * Copy a header list into a new `Headers` object with the given guard. Internal.
 *
 * @param source - The headers to copy.
 * @param guard - The copy's guard.
 * @returns The copy.
 */
export function copyHeaders(source: Headers, guard: HeadersGuard): Headers {
  const copy = new Headers();
  for (const entry of source["list"]) {
    copy["list"].push(new HeaderEntry(entry.name, entry.lowerName, entry.value));
  }
  copy["guard"] = guard;
  return copy;
}

/**
 * Append a header, bypassing the guard (used to set `Content-Type` from a body, and for headers
 * received from the host). The name and value are validated. Internal.
 *
 * @param headers - The headers.
 * @param name - The header name.
 * @param value - The value.
 */
export function appendHeaderUnguarded(headers: Headers, name: string, value: string): void {
  headers["appendUnchecked"](validName(name), validValue(value));
}

/**
 * Set a header, bypassing the guard. Internal.
 *
 * @param headers - The headers.
 * @param name - The header name.
 * @param value - The value.
 */
export function setHeaderUnguarded(headers: Headers, name: string, value: string): void {
  headers["setUnchecked"](validName(name), validValue(value));
}

/**
 * Remove a header, bypassing the guard. Internal.
 *
 * @param headers - The headers.
 * @param name - The header name.
 */
export function deleteHeaderUnguarded(headers: Headers, name: string): void {
  headers["removeAll"](asciiLowercase(name));
}

/**
 * Remove every header, bypassing the guard. Internal.
 *
 * @param headers - The headers.
 */
export function clearHeaders(headers: Headers): void {
  headers["list"] = [];
  headers["sorted"] = null;
}
