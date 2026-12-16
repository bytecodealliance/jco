/**
 * `URLSearchParams` (WHATWG URL standard) and the `application/x-www-form-urlencoded` parser and
 * serializer it is built on.
 *
 * Spec deviations:
 * - The iterators are generators rather than WebIDL "URLSearchParams Iterator" objects, so their
 *   prototype and class string differ; `[Symbol.iterator]` is a separate method that returns
 *   `entries()` rather than the same function object.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 *
 * Internal hooks (not exported from the package index) let `URL` connect its `searchParams`
 * object: {@link URLSearchParamsOwner}, {@link connectSearchParams} and {@link replaceSearchParams}.
 */
import { stringFromCodePoints, toUSVString, utf8Decode, utf8Encode } from "./internal/utf8.js";
import { collectIterable, isObject, iteratorMethod } from "./internal/webidl.js";

/** One name-value pair of a parsed form. */
export class FormUrlencodedPair {
  name: string;
  value: string;

  constructor(name: string, value: string) {
    this.name = name;
    this.value = value;
  }
}

/**
 * Value of a hexadecimal digit, or -1.
 *
 * @param byte - An ASCII byte.
 * @returns The digit's value, or -1 if `byte` isn't a hex digit.
 */
function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) {
    return byte - 0x30;
  }
  if (byte >= 0x41 && byte <= 0x46) {
    return byte - 0x41 + 10;
  }
  if (byte >= 0x61 && byte <= 0x66) {
    return byte - 0x61 + 10;
  }
  return -1;
}

/**
 * Percent-decode a byte sequence, optionally turning `+` into a space first (URL standard
 * "percent-decode"; `+` handling is the form-urlencoded parser's step).
 *
 * @param bytes - The bytes.
 * @param plusAsSpace - Whether 0x2B becomes 0x20.
 * @returns The decoded bytes.
 */
export function percentDecodeBytes(bytes: Uint8Array, plusAsSpace: boolean): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let length = 0;
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i] ?? 0;
    if (byte === 0x25 && i + 2 < bytes.length) {
      const high = hexValue(bytes[i + 1] ?? 0);
      const low = hexValue(bytes[i + 2] ?? 0);
      if (high >= 0 && low >= 0) {
        out[length++] = high * 16 + low;
        i += 3;
        continue;
      }
    }
    out[length++] = plusAsSpace && byte === 0x2b ? 0x20 : byte;
    i++;
  }
  return out.slice(0, length);
}

/**
 * Parse `application/x-www-form-urlencoded` input.
 *
 * @param input - The bytes to parse (a string is UTF-8 encoded first by the caller).
 * @returns The name-value pairs, in order.
 */
export function parseFormUrlencodedBytes(input: Uint8Array): FormUrlencodedPair[] {
  const pairs: FormUrlencodedPair[] = [];
  let start = 0;
  while (start <= input.length) {
    let end = input.indexOf(0x26, start);
    if (end < 0) {
      end = input.length;
    }
    const sequence = input.subarray(start, end);
    start = end + 1;
    if (sequence.length === 0) {
      continue;
    }

    let equals = sequence.indexOf(0x3d);
    if (equals < 0) {
      equals = sequence.length;
    }
    const name = sequence.subarray(0, equals);
    const value = equals < sequence.length ? sequence.subarray(equals + 1) : new Uint8Array(0);
    pairs.push(
      new FormUrlencodedPair(
        utf8Decode(percentDecodeBytes(name, true), false),
        utf8Decode(percentDecodeBytes(value, true), false),
      ),
    );
  }
  return pairs;
}

/**
 * Parse an `application/x-www-form-urlencoded` string.
 *
 * @param input - The string; it's UTF-8 encoded before parsing.
 * @returns The name-value pairs, in order.
 */
export function parseFormUrlencoded(input: string): FormUrlencodedPair[] {
  return parseFormUrlencodedBytes(utf8Encode(input));
}

/** Uppercase hex digits for percent-encoding. */
const HEX = "0123456789ABCDEF";

/**
 * Serialize one string with the `application/x-www-form-urlencoded` percent-encode set and
 * spaces as `+`.
 *
 * @param input - The string; it's UTF-8 encoded first.
 * @returns The encoded string.
 */
export function formUrlencodedEncode(input: string): string {
  const bytes = utf8Encode(input);
  const points: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    const keep =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2a ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f;
    if (keep) {
      points.push(byte);
    } else if (byte === 0x20) {
      points.push(0x2b);
    } else {
      points.push(0x25, HEX.charCodeAt(byte >> 4), HEX.charCodeAt(byte & 0xf));
    }
  }
  return stringFromCodePoints(points);
}

/**
 * Serialize name-value pairs as `application/x-www-form-urlencoded`.
 *
 * @param pairs - The pairs.
 * @returns The serialized form.
 */
export function serializeFormUrlencoded(pairs: FormUrlencodedPair[]): string {
  let out = "";
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (pair === undefined) {
      continue;
    }
    if (i > 0) {
      out += "&";
    }
    out += formUrlencodedEncode(pair.name) + "=" + formUrlencodedEncode(pair.value);
  }
  return out;
}

/**
 * The object a `URLSearchParams` reports changes to: the `URL` whose `searchParams` it is.
 * Implemented by the `URL` class; not part of the public API.
 */
export abstract class URLSearchParamsOwner {
  /**
   * The list changed; set the URL's query to `query` (`null` when the list is empty).
   *
   * @param query - The serialized list, or `null`.
   */
  abstract searchParamsChanged(query: string | null): void;
}

/**
 * What a `URLSearchParams` constructor accepts: the WebIDL union
 * `(sequence<sequence<USVString>> or record<USVString, USVString> or USVString)`. Any iterable of
 * pairs is a sequence, including another `URLSearchParams`.
 */
export type URLSearchParamsInit = Iterable<Iterable<string>> | Record<string, string> | string;

/**
 * Convert a sequence of pairs, as `sequence<sequence<USVString>>`, to the pair list.
 *
 * @param method - The init object's `@@iterator` method, bound to it.
 * @returns The pairs.
 * @throws TypeError if an item is not an iterable of exactly two values.
 */
function pairsFromSequence(method: () => unknown): FormUrlencodedPair[] {
  return collectIterable(method, (item: unknown): FormUrlencodedPair => {
    const itemMethod = isObject(item) ? iteratorMethod(item) : undefined;
    if (itemMethod === undefined) {
      throw new TypeError("Each URLSearchParams pair must be an iterable");
    }
    const pair = collectIterable(itemMethod, toUSVString);
    const [name, value] = pair;
    if (pair.length !== 2 || name === undefined || value === undefined) {
      throw new TypeError("Each URLSearchParams pair must have exactly two items");
    }
    return new FormUrlencodedPair(name, value);
  });
}

/**
 * Convert an object, as `record<USVString, USVString>`, to the pair list: its own enumerable
 * properties in property order. Keys that are equal after conversion keep the first one's place
 * and the last one's value.
 *
 * @param init - The object.
 * @returns The pairs.
 * @throws TypeError for an enumerable symbol-keyed property.
 */
function pairsFromRecord(init: object): FormUrlencodedPair[] {
  const record = new Map<string, string>();
  for (const key of Reflect.ownKeys(init)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(init, key);
    if (descriptor === undefined || descriptor.enumerable !== true) {
      continue;
    }
    const name = toUSVString(key);
    record.set(name, toUSVString(Reflect.get(init, key)));
  }
  const pairs: FormUrlencodedPair[] = [];
  for (const [name, value] of record) {
    pairs.push(new FormUrlencodedPair(name, value));
  }
  return pairs;
}

/** Query parameters of a URL, as an ordered list of name-value pairs. */
export class URLSearchParams {
  private list: FormUrlencodedPair[] = [];
  private owner: URLSearchParamsOwner | null = null;

  /**
   * Create a list of parameters.
   *
   * @param init - A query string (a leading `?` is ignored), an iterable of name-value pairs, or a
   *   record of names to values. Other values are converted to a string.
   * @throws TypeError if a pair doesn't have exactly two items, or a value can't be converted.
   */
  constructor(init: URLSearchParamsInit = "") {
    // WebIDL union conversion: an object with `@@iterator` is a sequence, any other object a
    // record, and anything else a string.
    const value: unknown = init;
    if (isObject(value)) {
      const method = iteratorMethod(value);
      this.list = method === undefined ? pairsFromRecord(value) : pairsFromSequence(method);
      return;
    }
    const text = toUSVString(value);
    const query = text.length > 0 && text.charCodeAt(0) === 0x3f ? text.substring(1) : text;
    this.list = parseFormUrlencoded(query);
  }

  /** The number of name-value pairs. */
  get size(): number {
    return this.list.length;
  }

  /**
   * Add a pair at the end.
   *
   * @param name - The name.
   * @param value - The value.
   */
  append(name: string, value: string): void {
    this.list.push(new FormUrlencodedPair(toUSVString(name), toUSVString(value)));
    this.update();
  }

  /**
   * Remove every pair with this name, or, given `value`, every pair with this name and value.
   *
   * @param name - The name.
   * @param value - Optional value to match as well.
   */
  delete(name: string, value: string | undefined = undefined): void {
    const key = toUSVString(name);
    const match = value === undefined ? null : toUSVString(value);
    this.list = this.list.filter(
      (pair) => !(pair.name === key && (match === null || pair.value === match)),
    );
    this.update();
  }

  /**
   * The value of the first pair with this name.
   *
   * @param name - The name.
   * @returns The value, or `null` if there's no such pair.
   */
  get(name: string): string | null {
    const key = toUSVString(name);
    for (const pair of this.list) {
      if (pair.name === key) {
        return pair.value;
      }
    }
    return null;
  }

  /**
   * The values of every pair with this name, in order.
   *
   * @param name - The name.
   * @returns The values.
   */
  getAll(name: string): string[] {
    const key = toUSVString(name);
    const values: string[] = [];
    for (const pair of this.list) {
      if (pair.name === key) {
        values.push(pair.value);
      }
    }
    return values;
  }

  /**
   * Whether a pair with this name (and, given `value`, this value) exists.
   *
   * @param name - The name.
   * @param value - Optional value to match as well.
   * @returns `true` if there is such a pair.
   */
  has(name: string, value: string | undefined = undefined): boolean {
    const key = toUSVString(name);
    const match = value === undefined ? null : toUSVString(value);
    for (const pair of this.list) {
      if (pair.name === key && (match === null || pair.value === match)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Set the first pair with this name to `value` and remove the others, or append a pair if
   * there is none.
   *
   * @param name - The name.
   * @param value - The value.
   */
  set(name: string, value: string): void {
    const key = toUSVString(name);
    const text = toUSVString(value);
    const next: FormUrlencodedPair[] = [];
    let found = false;
    for (const pair of this.list) {
      if (pair.name !== key) {
        next.push(pair);
      } else if (!found) {
        found = true;
        next.push(new FormUrlencodedPair(key, text));
      }
    }
    if (!found) {
      next.push(new FormUrlencodedPair(key, text));
    }
    this.list = next;
    this.update();
  }

  /** Sort the pairs by name, by UTF-16 code units, keeping the order of pairs with equal names. */
  sort(): void {
    // Array.prototype.sort is stable (ES2019), and `<` on strings compares code units.
    this.list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.update();
  }

  /**
   * Call `callback` for each pair, in order. Pairs added during the walk are visited too.
   *
   * @param callback - Called with the value, the name and this object.
   * @param thisArg - The `this` value for `callback`.
   * @throws TypeError if `callback` is not callable.
   */
  forEach(
    callback: (value: string, name: string, parent: URLSearchParams) => void,
    thisArg: unknown = undefined,
  ): void {
    if (typeof callback !== "function") {
      throw new TypeError("The callback provided as parameter 1 is not a function");
    }
    for (let i = 0; i < this.list.length; i++) {
      const pair = this.list[i];
      if (pair !== undefined) {
        Reflect.apply(callback, thisArg, [pair.value, pair.name, this]);
      }
    }
  }

  /**
   * Iterate over the `[name, value]` pairs. The iterator tracks a position in the live list, so
   * changes made during iteration are seen, as WebIDL pair iterators do.
   *
   * @returns An iterator of `[name, value]` pairs.
   */
  *entries(): IterableIterator<[string, string]> {
    for (let i = 0; i < this.list.length; i++) {
      const pair = this.list[i];
      if (pair !== undefined) {
        yield [pair.name, pair.value];
      }
    }
  }

  /**
   * Iterate over the names, in order (a name appears once per pair).
   *
   * @returns An iterator of names.
   */
  *keys(): IterableIterator<string> {
    for (let i = 0; i < this.list.length; i++) {
      const pair = this.list[i];
      if (pair !== undefined) {
        yield pair.name;
      }
    }
  }

  /**
   * Iterate over the values, in order.
   *
   * @returns An iterator of values.
   */
  *values(): IterableIterator<string> {
    for (let i = 0; i < this.list.length; i++) {
      const pair = this.list[i];
      if (pair !== undefined) {
        yield pair.value;
      }
    }
  }

  /**
   * Iterate over the `[name, value]` pairs, like {@link URLSearchParams.entries}.
   *
   * @returns An iterator of `[name, value]` pairs.
   */
  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }

  /** `"URLSearchParams"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "URLSearchParams";
  }

  /**
   * Serialize as `application/x-www-form-urlencoded`, without a leading `?`.
   *
   * @returns The query string.
   */
  toString(): string {
    return serializeFormUrlencoded(this.list);
  }

  /** Report a change to the owning `URL`, if any. */
  private update(): void {
    if (this.owner === null) {
      return;
    }
    const serialized = serializeFormUrlencoded(this.list);
    this.owner.searchParamsChanged(serialized === "" ? null : serialized);
  }
}

/**
 * Connect a `URLSearchParams` to the `URL` that owns it, so changes update the URL's query.
 * Internal hook for `URL`.
 *
 * @param params - The `searchParams` object.
 * @param owner - The URL.
 */
export function connectSearchParams(params: URLSearchParams, owner: URLSearchParamsOwner): void {
  params["owner"] = owner;
}

/**
 * Replace the list with the parsed `query`, without notifying the owner (the URL's query was set
 * directly). Internal hook for `URL`.
 *
 * @param params - The `searchParams` object.
 * @param query - The new query, without a leading `?`, or `null` for none.
 */
export function replaceSearchParams(params: URLSearchParams, query: string | null): void {
  params["list"] = query === null ? [] : parseFormUrlencoded(query);
}

/**
 * The name-value pairs of a `URLSearchParams`, for body extraction. Internal hook.
 *
 * @param params - The parameters.
 * @returns A copy of the list.
 */
export function searchParamsList(params: URLSearchParams): FormUrlencodedPair[] {
  return params["list"].slice();
}
