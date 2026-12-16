/**
 * `Request` (WHATWG Fetch standard), including the `Body` mixin members.
 *
 * Spec deviations:
 * - There is no environment settings object: relative URLs (and relative `referrer` values)
 *   throw `TypeError`, as if there were no base URL. `referrer` values other than `""` and
 *   `about:client` are kept as given after parsing, without a same-origin check.
 * - `mode: "no-cors"` is accepted but has no CORS-safelisting effect on headers (see `headers.ts`);
 *   `mode`, `credentials`, `cache`, `integrity`, `keepalive`, `priority`, `referrer` and
 *   `referrerPolicy` are stored and reported but don't change how `fetch` behaves.
 * - `duplex` is required (as `"half"`) for stream bodies, as specified.
 * - `json()` resolves to `unknown` rather than `any` (see `body.ts`).
 * - `Symbol.toStringTag` is an accessor on the prototype rather than a data property.
 */
import { AbortController, AbortSignal } from "./abort.js";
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
  isBodyUnusable,
  isBodyUsed,
  proxyBody,
} from "./body.js";
import type { BodyInit } from "./body.js";
import type { Blob } from "./blob.js";
import type { FormData } from "./form-data.js";
import {
  Headers,
  appendHeaderUnguarded,
  copyHeaders,
  fillHeaders,
  isHttpToken,
  setHeadersGuard,
} from "./headers.js";
import type { HeadersInit } from "./headers.js";
import { parseUrl } from "./internal/url-hook.js";
import { toUSVString } from "./internal/utf8.js";
import type { ReadableStream } from "./streams/readable.js";
import type { URL } from "./url.js";

/**
 * What `Request` and `fetch` take as the resource: the WebIDL union `(Request or USVString)`.
 * Their parameters also name `URL`, which converts through its string form, as lib.dom does.
 */
export type RequestInfo = Request | string;

export type RequestMode = "navigate" | "same-origin" | "no-cors" | "cors";
export type RequestCredentials = "omit" | "same-origin" | "include";
export type RequestCache =
  | "default"
  | "no-store"
  | "reload"
  | "no-cache"
  | "force-cache"
  | "only-if-cached";
export type RequestRedirect = "follow" | "error" | "manual";
export type RequestDuplex = "half";
export type RequestPriority = "high" | "low" | "auto";
export type RequestDestination =
  | ""
  | "audio"
  | "audioworklet"
  | "document"
  | "embed"
  | "font"
  | "frame"
  | "iframe"
  | "image"
  | "json"
  | "manifest"
  | "object"
  | "paintworklet"
  | "report"
  | "script"
  | "sharedworker"
  | "style"
  | "track"
  | "video"
  | "worker"
  | "xslt";
export type ReferrerPolicy =
  | ""
  | "no-referrer"
  | "no-referrer-when-downgrade"
  | "same-origin"
  | "origin"
  | "strict-origin"
  | "origin-when-cross-origin"
  | "strict-origin-when-cross-origin"
  | "unsafe-url";

/** The `RequestInit` dictionary. */
export interface RequestInit {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  referrer?: string;
  referrerPolicy?: ReferrerPolicy;
  mode?: RequestMode;
  credentials?: RequestCredentials;
  cache?: RequestCache;
  redirect?: RequestRedirect;
  integrity?: string;
  keepalive?: boolean;
  signal?: AbortSignal | null;
  duplex?: RequestDuplex;
  priority?: RequestPriority;
  /** Only `null` is allowed. */
  window?: null;
}

const MODES: string[] = ["navigate", "same-origin", "no-cors", "cors"];
const CREDENTIALS: string[] = ["omit", "same-origin", "include"];
const CACHES: string[] = [
  "default",
  "no-store",
  "reload",
  "no-cache",
  "force-cache",
  "only-if-cached",
];
const REDIRECTS: string[] = ["follow", "error", "manual"];
const PRIORITIES: string[] = ["high", "low", "auto"];
const POLICIES: string[] = [
  "",
  "no-referrer",
  "no-referrer-when-downgrade",
  "same-origin",
  "origin",
  "strict-origin",
  "origin-when-cross-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
];

/**
 * Check a WebIDL enum value.
 *
 * @param value - The value given.
 * @param allowed - The enum's values.
 * @param what - The member name, for the error.
 * @returns The value as a string.
 * @throws TypeError if it isn't one of `allowed`.
 */
function enumValue(value: string, allowed: string[], what: string): string {
  const text = String(value);
  if (allowed.indexOf(text) < 0) {
    throw new TypeError(`Invalid ${what}: "${text}"`);
  }
  return text;
}

/**
 * Normalize a method: validate it, reject forbidden ones and uppercase the standard ones.
 *
 * @param method - The method.
 * @returns The normalized method.
 * @throws TypeError for an invalid or forbidden method.
 */
export function normalizeMethod(method: string): string {
  const text = String(method);
  if (!isHttpToken(text)) {
    throw new TypeError(`Invalid method: "${text}"`);
  }
  const upper = text.toUpperCase();
  if (upper === "CONNECT" || upper === "TRACE" || upper === "TRACK") {
    throw new TypeError(`Forbidden method: "${text}"`);
  }
  if (
    upper === "DELETE" ||
    upper === "GET" ||
    upper === "HEAD" ||
    upper === "OPTIONS" ||
    upper === "POST" ||
    upper === "PUT"
  ) {
    return upper;
  }
  return text;
}

/**
 * Whether a `RequestInit` has any member present (WebIDL treats `undefined` as absent).
 *
 * @param init - The dictionary.
 * @returns `true` if any member is present.
 */
function hasAnyMember(init: RequestInit): boolean {
  return (
    init.method !== undefined ||
    init.headers !== undefined ||
    init.body !== undefined ||
    init.referrer !== undefined ||
    init.referrerPolicy !== undefined ||
    init.mode !== undefined ||
    init.credentials !== undefined ||
    init.cache !== undefined ||
    init.redirect !== undefined ||
    init.integrity !== undefined ||
    init.keepalive !== undefined ||
    init.signal !== undefined ||
    init.duplex !== undefined ||
    init.priority !== undefined ||
    init.window !== undefined
  );
}

/** An HTTP request, as used by `fetch`. */
export class Request {
  private methodValue: string = "GET";
  private urlValue: string = "";
  private headersValue: Headers;
  private inner: InnerBody | null = null;
  private signalValue: AbortSignal;
  private referrerValue: string = "about:client";
  private referrerPolicyValue: ReferrerPolicy = "";
  private modeValue: RequestMode = "cors";
  private credentialsValue: RequestCredentials = "same-origin";
  private cacheValue: RequestCache = "default";
  private redirectValue: RequestRedirect = "follow";
  private integrityValue: string = "";
  private keepaliveValue: boolean = false;
  private priorityValue: RequestPriority = "auto";

  /**
   * Create a request.
   *
   * @param input - An absolute URL (a string, a `URL`, or any value converted to a string), or a
   *   `Request` to copy (its body is moved, not copied).
   * @param init - Members to set or override.
   * @throws TypeError for an invalid URL, method, header, enum value or body combination, or if
   *   `input`'s body was already used.
   */
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const options: RequestInit = init === undefined || init === null ? {} : init;
    let fallbackSignal: AbortSignal | null = null;
    let inputBody: InnerBody | null = null;
    let inputHeaders: Headers | null = null;

    // Steps 5–6: the URL, or the state of the input request.
    if (input instanceof Request) {
      this.methodValue = input.methodValue;
      this.urlValue = input.urlValue;
      this.referrerValue = input.referrerValue;
      this.referrerPolicyValue = input.referrerPolicyValue;
      this.modeValue = input.modeValue;
      this.credentialsValue = input.credentialsValue;
      this.cacheValue = input.cacheValue;
      this.redirectValue = input.redirectValue;
      this.integrityValue = input.integrityValue;
      this.keepaliveValue = input.keepaliveValue;
      this.priorityValue = input.priorityValue;
      fallbackSignal = input.signalValue;
      inputBody = input.inner;
      inputHeaders = input.headersValue;
    } else {
      const text = toUSVString(input);
      const parsed = parseUrl(text, null);
      if (parsed === null) {
        throw new TypeError(`Invalid URL: "${text}"`);
      }
      if (parsed.username !== "" || parsed.password !== "") {
        throw new TypeError("Request URLs can't include credentials");
      }
      this.urlValue = parsed.href;
    }

    if (options.window !== undefined && options.window !== null) {
      throw new TypeError("RequestInit.window must be null");
    }

    // Step 13: any init member resets navigation-related state.
    if (hasAnyMember(options)) {
      if (this.modeValue === "navigate") {
        this.modeValue = "same-origin";
      }
      this.referrerValue = "about:client";
      this.referrerPolicyValue = "";
    }

    if (options.referrer !== undefined) {
      const referrer = String(options.referrer);
      if (referrer === "") {
        this.referrerValue = "";
      } else {
        const parsed = parseUrl(referrer, null);
        if (parsed === null) {
          throw new TypeError(`Invalid referrer URL: "${referrer}"`);
        }
        this.referrerValue = parsed.href;
      }
    }
    if (options.referrerPolicy !== undefined) {
      this.referrerPolicyValue = enumValue(
        options.referrerPolicy,
        POLICIES,
        "referrerPolicy",
      ) as ReferrerPolicy;
    }
    if (options.mode !== undefined) {
      const mode = enumValue(options.mode, MODES, "mode") as RequestMode;
      if (mode === "navigate") {
        throw new TypeError('Request mode can\'t be "navigate"');
      }
      this.modeValue = mode;
    }
    if (options.credentials !== undefined) {
      this.credentialsValue = enumValue(
        options.credentials,
        CREDENTIALS,
        "credentials",
      ) as RequestCredentials;
    }
    if (options.cache !== undefined) {
      this.cacheValue = enumValue(options.cache, CACHES, "cache") as RequestCache;
    }
    if (this.cacheValue === "only-if-cached" && this.modeValue !== "same-origin") {
      throw new TypeError('cache "only-if-cached" requires mode "same-origin"');
    }
    if (options.redirect !== undefined) {
      this.redirectValue = enumValue(options.redirect, REDIRECTS, "redirect") as RequestRedirect;
    }
    if (options.integrity !== undefined) {
      this.integrityValue = String(options.integrity);
    }
    if (options.keepalive !== undefined) {
      this.keepaliveValue = Boolean(options.keepalive);
    }
    if (options.method !== undefined) {
      this.methodValue = normalizeMethod(options.method);
    }
    if (options.priority !== undefined) {
      this.priorityValue = enumValue(options.priority, PRIORITIES, "priority") as RequestPriority;
    }
    if (options.duplex !== undefined) {
      enumValue(options.duplex, ["half"], "duplex");
    }

    // Step 30: the signal follows the init signal, or the input request's.
    let signal = fallbackSignal;
    if (options.signal !== undefined) {
      signal = options.signal;
    }
    if (signal !== null && !(signal instanceof AbortSignal)) {
      throw new TypeError("RequestInit.signal must be an AbortSignal");
    }
    this.signalValue = signal === null ? new AbortController().signal : AbortSignal.any([signal]);

    // Steps 31–32: headers.
    this.headersValue = new Headers();
    if (options.headers !== undefined) {
      fillHeaders(this.headersValue, options.headers);
    } else if (inputHeaders !== null) {
      this.headersValue = copyHeaders(inputHeaders, "none");
    }
    setHeadersGuard(this.headersValue, "request");

    // Steps 34–36: a body is not allowed with GET or HEAD.
    const initBodyGiven = options.body !== undefined && options.body !== null;
    if (
      (initBodyGiven || inputBody !== null) &&
      (this.methodValue === "GET" || this.methodValue === "HEAD")
    ) {
      throw new TypeError("Request with GET/HEAD method cannot have body");
    }

    let initBody: InnerBody | null = null;
    if (options.body !== undefined && options.body !== null) {
      const extracted = extractBody(options.body);
      initBody = extracted.body;
      if (extracted.type !== null && !this.headersValue.has("Content-Type")) {
        appendHeaderUnguarded(this.headersValue, "Content-Type", extracted.type);
      }
    }

    // Step 39: a stream body needs `duplex: "half"`.
    const inputOrInitBody = initBody !== null ? initBody : inputBody;
    if (
      inputOrInitBody !== null &&
      inputOrInitBody.source === null &&
      initBody !== null &&
      options.duplex === undefined
    ) {
      throw new TypeError('RequestInit.duplex must be "half" when the body is a ReadableStream');
    }

    // Step 41: a body taken from the input request is moved, leaving the input used.
    let finalBody = inputOrInitBody;
    if (initBody === null && inputBody !== null) {
      if (isBodyUnusable(inputBody)) {
        throw new TypeError("The input request's body has already been used");
      }
      finalBody = proxyBody(inputBody);
    }
    this.inner = finalBody;
  }

  /** The method, for example `"GET"`. */
  get method(): string {
    return this.methodValue;
  }

  /** The URL, serialized. */
  get url(): string {
    return this.urlValue;
  }

  /** The headers (guard `request`). */
  get headers(): Headers {
    return this.headersValue;
  }

  /** Always `""`: there are no destinations outside a browser. */
  get destination(): RequestDestination {
    return "";
  }

  /** `""` for no referrer, `"about:client"` for the default, or a URL. */
  get referrer(): string {
    return this.referrerValue;
  }

  /** The referrer policy. */
  get referrerPolicy(): ReferrerPolicy {
    return this.referrerPolicyValue;
  }

  /** The mode. */
  get mode(): RequestMode {
    return this.modeValue;
  }

  /** The credentials mode. */
  get credentials(): RequestCredentials {
    return this.credentialsValue;
  }

  /** The cache mode. */
  get cache(): RequestCache {
    return this.cacheValue;
  }

  /** The redirect mode. */
  get redirect(): RequestRedirect {
    return this.redirectValue;
  }

  /** The subresource integrity metadata. */
  get integrity(): string {
    return this.integrityValue;
  }

  /** Whether the request may outlive its environment. */
  get keepalive(): boolean {
    return this.keepaliveValue;
  }

  /** Always `false`. */
  get isReloadNavigation(): boolean {
    return false;
  }

  /** Always `false`. */
  get isHistoryNavigation(): boolean {
    return false;
  }

  /** The signal that aborts this request. */
  get signal(): AbortSignal {
    return this.signalValue;
  }

  /** Always `"half"`. */
  get duplex(): RequestDuplex {
    return "half";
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
   * Read the body into a `Blob` typed with the request's MIME type.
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

  /** `"Request"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "Request";
  }

  /**
   * Copy the request. The body is teed, so both copies can be read.
   *
   * @returns The copy.
   * @throws TypeError if the body has been used.
   */
  clone(): Request {
    if (isBodyUnusable(this.inner)) {
      throw new TypeError("Request body has already been used");
    }
    const copy = new Request(this.urlValue);
    copy.methodValue = this.methodValue;
    copy.headersValue = copyHeaders(this.headersValue, "request");
    copy.inner = this.inner === null ? null : cloneBody(this.inner);
    copy.signalValue = AbortSignal.any([this.signalValue]);
    copy.referrerValue = this.referrerValue;
    copy.referrerPolicyValue = this.referrerPolicyValue;
    copy.modeValue = this.modeValue;
    copy.credentialsValue = this.credentialsValue;
    copy.cacheValue = this.cacheValue;
    copy.redirectValue = this.redirectValue;
    copy.integrityValue = this.integrityValue;
    copy.keepaliveValue = this.keepaliveValue;
    copy.priorityValue = this.priorityValue;
    return copy;
  }
}

/**
 * A request's body. Internal: `fetch` reads it.
 *
 * @param request - The request.
 * @returns The body, or `null`.
 */
export function requestBody(request: Request): InnerBody | null {
  return request["inner"];
}
