/**
 * `Response` (WHATWG Fetch standard), including the `Body` mixin members and the static
 * `error()`, `redirect()` and `json()`.
 *
 * Spec deviations:
 * - `Response.json(data, init?)` takes `unknown` and `json()` on an instance resolves to
 *   `unknown`, where WebIDL says `any` (see `body.ts`).
 * - `Response.redirect()` has no base URL, so `url` must be absolute.
 * - Responses from `fetch` have type `"basic"`; a `redirect: "manual"` fetch returns the redirect
 *   response itself (status 3xx, headers readable) rather than an opaque-redirect filtered
 *   response, as is usual for server-side runtimes without CORS.
 * - `Symbol.toStringTag` is an accessor on the prototype rather than a data property.
 */
import {
  InnerBody,
  bodyArrayBuffer,
  bodyBlob,
  bodyBytes,
  bodyFormData,
  bodyJson,
  bodyText,
  cloneBody,
  extractBody,
  extractStringBody,
  isBodyUnusable,
  isBodyUsed,
} from "./body.js";
import type { BodyInit } from "./body.js";
import type { Blob } from "./blob.js";
import type { FormData } from "./form-data.js";
import {
  Headers,
  appendHeaderUnguarded,
  copyHeaders,
  fillHeaders,
  headersGuard,
  setHeadersGuard,
} from "./headers.js";
import type { HeadersInit } from "./headers.js";
import { parseUrl } from "./internal/url-hook.js";
import { toUSVString } from "./internal/utf8.js";
import type { ReadableStream } from "./streams/readable.js";
import type { URL } from "./url.js";

/** The kind of response. */
export type ResponseType = "basic" | "cors" | "default" | "error" | "opaque" | "opaqueredirect";

/** The `ResponseInit` dictionary. */
export interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
}

/**
 * WebIDL's conversion to `unsigned short` (without `[EnforceRange]`): to a number, truncated and
 * wrapped modulo 2^16, with `NaN` and infinities becoming 0.
 *
 * @param value - The value.
 * @returns An integer from 0 to 65535.
 * @throws TypeError for a symbol or a BigInt.
 */
function toUnsignedShort(value: unknown): number {
  if (typeof value === "bigint") {
    throw new TypeError("Cannot convert a BigInt value to a number");
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  const wrapped = Math.trunc(number) % 65536;
  return wrapped < 0 ? wrapped + 65536 : wrapped;
}

/**
 * Whether a status is a redirect status (301, 302, 303, 307 or 308).
 *
 * @param status - The status code.
 * @returns `true` for a redirect status.
 */
export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Whether a status is a null body status (101, 103, 204, 205 or 304).
 *
 * @param status - The status code.
 * @returns `true` if responses with this status have no body.
 */
export function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 103 || status === 204 || status === 205 || status === 304;
}

/**
 * Whether `text` matches the `reason-phrase` production (tab, space, VCHAR, obs-text).
 *
 * @param text - The status text.
 * @returns `true` if valid.
 */
function isReasonPhrase(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!(code === 0x09 || (code >= 0x20 && code <= 0x7e) || (code >= 0x80 && code <= 0xff))) {
      return false;
    }
  }
  return true;
}

/** An HTTP response. */
export class Response {
  private typeValue: ResponseType = "default";
  private urlList: string[] = [];
  private statusValue: number = 200;
  private statusTextValue: string = "";
  private headersValue: Headers;
  private inner: InnerBody | null = null;

  /**
   * Create a response.
   *
   * @param body - The body, or `null`.
   * @param init - Status, status text and headers.
   * @throws RangeError for a status outside 200–599; TypeError for an invalid status text or
   *   header, or a body with a null body status.
   */
  constructor(body?: BodyInit | null, init?: ResponseInit) {
    const options: ResponseInit = init === undefined || init === null ? {} : init;
    this.headersValue = new Headers();
    setHeadersGuard(this.headersValue, "response");

    const extracted = body === undefined || body === null ? null : extractBody(body);
    initializeResponse(
      this,
      options,
      extracted === null ? null : extracted.body,
      extracted === null ? null : extracted.type,
    );
  }

  /**
   * A network error response: type `"error"`, status 0, immutable empty headers.
   *
   * @returns The response.
   */
  static error(): Response {
    const response = new Response(null, { status: 200 });
    response.typeValue = "error";
    response.statusValue = 0;
    setHeadersGuard(response.headersValue, "immutable");
    return response;
  }

  /**
   * A redirect response with a `Location` header.
   *
   * @param url - The absolute URL to redirect to (a string or a `URL`).
   * @param status - A redirect status (default 302).
   * @returns The response, with immutable headers.
   * @throws TypeError for an invalid URL; RangeError for a non-redirect status.
   */
  static redirect(url: string | URL, status?: number): Response {
    const text = toUSVString(url);
    const parsed = parseUrl(text, null);
    if (parsed === null) {
      throw new TypeError(`Invalid URL: "${text}"`);
    }
    const code = status === undefined ? 302 : toUnsignedShort(status);
    if (!isRedirectStatus(code)) {
      throw new RangeError(`Invalid redirect status: ${code}`);
    }
    const response = new Response(null, { status: code });
    appendHeaderUnguarded(response.headersValue, "Location", parsed.href);
    setHeadersGuard(response.headersValue, "immutable");
    return response;
  }

  /**
   * A response whose body is `data` serialized as JSON, with `Content-Type: application/json`.
   *
   * @param data - The value to serialize.
   * @param init - Status, status text and headers.
   * @returns The response.
   * @throws TypeError if `data` can't be serialized.
   */
  static json(data: unknown, init?: ResponseInit): Response {
    const text = JSON.stringify(data);
    if (text === undefined) {
      throw new TypeError("Value can't be serialized as JSON");
    }
    const response = new Response(null, { status: 200 });
    const extracted = extractStringBody(text);
    response.headersValue = new Headers();
    setHeadersGuard(response.headersValue, "response");
    initializeResponse(
      response,
      init === undefined || init === null ? {} : init,
      extracted.body,
      "application/json",
    );
    return response;
  }

  /** The response type. */
  get type(): ResponseType {
    return this.typeValue;
  }

  /** The final URL, without its fragment, or `""`. */
  get url(): string {
    const last = this.urlList[this.urlList.length - 1];
    if (last === undefined) {
      return "";
    }
    const hash = last.indexOf("#");
    return hash < 0 ? last : last.substring(0, hash);
  }

  /** Whether the response came after following at least one redirect. */
  get redirected(): boolean {
    return this.urlList.length > 1;
  }

  /** The status code. */
  get status(): number {
    return this.statusValue;
  }

  /** Whether the status is in the range 200–299. */
  get ok(): boolean {
    return this.statusValue >= 200 && this.statusValue <= 299;
  }

  /** The status text. */
  get statusText(): string {
    return this.statusTextValue;
  }

  /** The headers. */
  get headers(): Headers {
    return this.headersValue;
  }

  /** The body as a stream, or `null`. */
  get body(): ReadableStream<Uint8Array> | null {
    return this.inner === null ? null : this.inner.stream;
  }

  /** Whether the body has been read. */
  get bodyUsed(): boolean {
    return isBodyUsed(this.inner);
  }

  /**
   * Read the body into an `ArrayBuffer`.
   *
   * @returns The bytes.
   */
  arrayBuffer(): Promise<ArrayBuffer> {
    return bodyArrayBuffer(this.inner);
  }

  /**
   * Read the body into a `Blob` typed with the response's MIME type.
   *
   * @returns The blob.
   */
  blob(): Promise<Blob> {
    return bodyBlob(this.inner, this.headersValue.get("Content-Type"));
  }

  /**
   * Read the body into a `Uint8Array`.
   *
   * @returns The bytes.
   */
  bytes(): Promise<Uint8Array> {
    return bodyBytes(this.inner);
  }

  /**
   * Parse the body as `multipart/form-data` or `application/x-www-form-urlencoded`.
   *
   * @returns The form.
   */
  formData(): Promise<FormData> {
    return bodyFormData(this.inner, this.headersValue.get("Content-Type"));
  }

  /**
   * Parse the body as JSON.
   *
   * @returns The parsed value; narrow it before use.
   */
  json(): Promise<unknown> {
    return bodyJson(this.inner);
  }

  /**
   * Read the body as UTF-8 text.
   *
   * @returns The text.
   */
  text(): Promise<string> {
    return bodyText(this.inner);
  }

  /** `"Response"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "Response";
  }

  /**
   * Copy the response. The body is teed, so both copies can be read.
   *
   * @returns The copy.
   * @throws TypeError if the body has been used.
   */
  clone(): Response {
    if (isBodyUnusable(this.inner)) {
      throw new TypeError("Response body has already been used");
    }
    const copy = new Response(null);
    copy.typeValue = this.typeValue;
    copy.urlList = this.urlList.slice();
    copy.statusValue = this.statusValue;
    copy.statusTextValue = this.statusTextValue;
    copy.headersValue = copyHeaders(this.headersValue, headersGuard(this.headersValue));
    copy.inner = this.inner === null ? null : cloneBody(this.inner);
    return copy;
  }
}

/**
 * The spec's "initialize a response".
 *
 * @param response - The response being constructed.
 * @param init - Status, status text and headers.
 * @param body - The extracted body, or `null`.
 * @param type - The body's implied `Content-Type`, or `null`.
 */
function initializeResponse(
  response: Response,
  init: ResponseInit,
  body: InnerBody | null,
  type: string | null,
): void {
  const status = init.status === undefined ? 200 : toUnsignedShort(init.status);
  if (status < 200 || status > 599) {
    throw new RangeError(`Invalid response status: ${String(init.status)}`);
  }
  const statusText = init.statusText === undefined ? "" : String(init.statusText);
  if (!isReasonPhrase(statusText)) {
    throw new TypeError(`Invalid status text: "${statusText}"`);
  }

  response["statusValue"] = status;
  response["statusTextValue"] = statusText;
  if (init.headers !== undefined) {
    fillHeaders(response["headersValue"], init.headers);
  }

  if (body !== null) {
    if (isNullBodyStatus(status)) {
      throw new TypeError(`Response with status ${status} cannot have a body`);
    }
    response["inner"] = body;
    if (type !== null && !response["headersValue"].has("Content-Type")) {
      appendHeaderUnguarded(response["headersValue"], "Content-Type", type);
    }
  }
}

/**
 * Build a response received over the network. Internal: used by `fetch`.
 *
 * @param status - The status code (any value from the host, including 1xx and 3xx).
 * @param statusText - The reason phrase.
 * @param headers - Header pairs; invalid ones are skipped.
 * @param body - The body, or `null`.
 * @param urlList - Every URL fetched, the final one last.
 * @returns The response, type `"basic"`, with immutable headers.
 */
export function networkResponse(
  status: number,
  statusText: string,
  headers: string[][],
  body: InnerBody | null,
  urlList: string[],
): Response {
  const response = new Response(null);
  response["typeValue"] = "basic";
  response["statusValue"] = status;
  response["statusTextValue"] = statusText;
  response["urlList"] = urlList.slice();
  for (const pair of headers) {
    try {
      appendHeaderUnguarded(response["headersValue"], pair[0] ?? "", pair[1] ?? "");
    } catch (e) {
      // A header the host passed through that isn't valid for Fetch: drop it.
      if (!(e instanceof TypeError)) {
        throw e;
      }
    }
  }
  setHeadersGuard(response["headersValue"], "immutable");
  response["inner"] = body;
  return response;
}
