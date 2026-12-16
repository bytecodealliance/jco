/**
 * `URL` (WHATWG URL standard), over the `jco:wintertc/url` component.
 *
 * Parsing, the setters and serialization run in Rust (Servo's `url` and `idna` crates). The class
 * keeps the parsed URL as a record of its serialized parts; each setter sends the current `href`
 * and the new value to the component and gets the new record back.
 *
 * Using this module makes the component import `jco:wintertc/url@0.1.0`; compose it with
 * `wintertc-url.wasm` (see the jco book page "WinterTC APIs").
 *
 * Spec deviations:
 * - Parsing follows the `url` crate, which lags the standard in places: an opaque path's trailing
 *   spaces are stripped rather than the last one percent-encoded, some `file:` URL edge cases
 *   differ, and IDNA rejects fewer invalid `xn--` labels. The WPT expectation file
 *   (`test/wintertc/wpt/expectations/url.ts`) lists each case.
 * - No `URL.createObjectURL` / `URL.revokeObjectURL` (blob URLs need a URL store the platform
 *   doesn't have).
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import { canParse as canParseUrl, parse as parseUrl, set as setUrl } from "jco:wintertc/url@0.1.0";
import type { UrlRecord } from "jco:wintertc/url@0.1.0";

import { toUSVString } from "./internal/utf8.js";
import {
  URLSearchParams,
  URLSearchParamsOwner,
  connectSearchParams,
  replaceSearchParams,
} from "./url-search-params.js";

/**
 * What the `URL` constructor and statics accept as a URL or base. The arguments are WebIDL
 * `USVString`s: any other value, such as a `URL`, is converted to a string.
 */
export type URLInput = string | URL;

/**
 * Parse with the component.
 *
 * @param url - The URL argument, converted to a `USVString`.
 * @param base - The base argument, if any (`undefined` means none).
 * @returns The record; `ok` is `false` if the URL is invalid.
 * @throws TypeError if an argument can't be converted to a string.
 */
function parseArguments(url: unknown, base: unknown): UrlRecord {
  return parseUrl(
    toUSVString(url),
    base !== undefined,
    base === undefined ? "" : toUSVString(base),
  );
}

/**
 * The query of a record, as the `URLSearchParams` list is parsed from it.
 *
 * @param record - A parsed URL.
 * @returns The query without `?`, or `null` when it is empty or absent.
 */
function queryOf(record: UrlRecord): string | null {
  return record.search === "" ? null : record.search.substring(1);
}

/** Reports changes to a URL's `searchParams` back to the URL. */
class SearchParamsLink extends URLSearchParamsOwner {
  private url: URL;

  constructor(url: URL) {
    super();
    this.url = url;
  }

  /**
   * Set the URL's query to the serialized parameters.
   *
   * @param query - The serialized list, or `null` when it is empty.
   */
  searchParamsChanged(query: string | null): void {
    this.url["updateQuery"](query);
  }
}

/** A parsed URL. */
export class URL {
  private record: UrlRecord;
  private params: URLSearchParams;

  /**
   * Parse `url`, resolved against `base` if given.
   *
   * @param url - An absolute URL, or a URL relative to `base`.
   * @param base - The base URL.
   * @throws TypeError if `url` (or `base`) is not a valid URL.
   */
  constructor(url: URLInput, base: URLInput | undefined = undefined) {
    const record = parseArguments(url, base);
    if (!record.ok) {
      throw new TypeError("Invalid URL");
    }
    this.record = record;
    this.params = new URLSearchParams(record.search);
    connectSearchParams(this.params, new SearchParamsLink(this));
  }

  /**
   * Parse `url` like the constructor, returning `null` instead of throwing.
   *
   * @param url - An absolute URL, or a URL relative to `base`.
   * @param base - The base URL.
   * @returns The URL, or `null` if it is not valid.
   */
  static parse(url: URLInput, base: URLInput | undefined = undefined): URL | null {
    return URL.canParse(url, base) ? new URL(url, base) : null;
  }

  /**
   * Whether `new URL(url, base)` would succeed.
   *
   * @param url - An absolute URL, or a URL relative to `base`.
   * @param base - The base URL.
   * @returns `true` if `url` is valid.
   */
  static canParse(url: URLInput, base: URLInput | undefined = undefined): boolean {
    return canParseUrl(
      toUSVString(url),
      base !== undefined,
      base === undefined ? "" : toUSVString(base),
    );
  }

  /**
   * Run a setter in the component and keep the result.
   *
   * @param attribute - The attribute to set, such as `"pathname"`.
   * @param value - The new value, converted to a `USVString`.
   * @returns `false` if the component rejected the value (only possible for `href`).
   * @throws TypeError if the value can't be converted to a string.
   */
  private apply(attribute: string, value: unknown): boolean {
    const record = setUrl(this.record.href, attribute, toUSVString(value));
    if (!record.ok) {
      return false;
    }
    this.record = record;
    return true;
  }

  /**
   * Set the query from the `searchParams` object (the `URLSearchParams` update steps).
   *
   * @param query - The serialized parameters, or `null` for no query.
   */
  private updateQuery(query: string | null): void {
    this.apply("search", query === null ? "" : query);
  }

  /** The whole URL. Setting it reparses; an invalid value throws a `TypeError`. */
  get href(): string {
    return this.record.href;
  }

  set href(value: string) {
    if (!this.apply("href", value)) {
      throw new TypeError("Invalid URL");
    }
    replaceSearchParams(this.params, queryOf(this.record));
  }

  /** The origin, such as `"https://example.com"`, or `"null"` for an opaque origin. */
  get origin(): string {
    return this.record.origin;
  }

  /** The scheme followed by `:`. */
  get protocol(): string {
    return this.record.protocol;
  }

  set protocol(value: string) {
    this.apply("protocol", value);
  }

  /** The username, percent-encoded. */
  get username(): string {
    return this.record.username;
  }

  set username(value: string) {
    this.apply("username", value);
  }

  /** The password, percent-encoded. */
  get password(): string {
    return this.record.password;
  }

  set password(value: string) {
    this.apply("password", value);
  }

  /** The host and, if not the default, `:port`. */
  get host(): string {
    return this.record.host;
  }

  set host(value: string) {
    this.apply("host", value);
  }

  /** The host without the port. */
  get hostname(): string {
    return this.record.hostname;
  }

  set hostname(value: string) {
    this.apply("hostname", value);
  }

  /** The port, or `""` for the scheme's default port or none. */
  get port(): string {
    return this.record.port;
  }

  set port(value: string) {
    this.apply("port", value);
  }

  /** The path. */
  get pathname(): string {
    return this.record.pathname;
  }

  set pathname(value: string) {
    this.apply("pathname", value);
  }

  /** The query with its leading `?`, or `""`. Setting it also replaces `searchParams`' list. */
  get search(): string {
    return this.record.search;
  }

  set search(value: string) {
    this.apply("search", value);
    replaceSearchParams(this.params, queryOf(this.record));
  }

  /** The query as a live `URLSearchParams`; changing it updates the URL. Always the same object. */
  get searchParams(): URLSearchParams {
    return this.params;
  }

  /** The fragment with its leading `#`, or `""`. */
  get hash(): string {
    return this.record.hash;
  }

  set hash(value: string) {
    this.apply("hash", value);
  }

  /**
   * The whole URL, like `href`.
   *
   * @returns The serialized URL.
   */
  toString(): string {
    return this.record.href;
  }

  /**
   * The whole URL, like `href`; used by `JSON.stringify`.
   *
   * @returns The serialized URL.
   */
  toJSON(): string {
    return this.record.href;
  }

  /** `"URL"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "URL";
  }
}
