/**
 * `fetch()` (WHATWG Fetch standard) on `wasi:http/client@0.3.0`.
 *
 * `fetch` builds a `Request`, sends each HTTP exchange with `wasi:http/client.send` (see
 * `internal/http-client.ts`), follows redirects itself (`wasi:http` performs exactly one exchange),
 * and builds the `Response`. Aborting the request's signal rejects the pending promise with the
 * signal's reason, cancels the request body, and errors the response body stream if it is still
 * being read. Using this module makes the component import `wasi:http/client@0.3.0` (which
 * `wasi:http/service` includes but `wasi:cli/command` doesn't).
 *
 * Spec deviations:
 * - Only `http:` and `https:` URLs are fetched; other schemes (`data:`, `blob:`, `about:`, `file:`)
 *   reject with `TypeError`.
 * - There is no CORS, no cache, no cookie store, no credentials handling, no referrer header, no
 *   CSP, no mixed-content or port blocking, and no `Accept`, `Accept-Language` or `User-Agent`
 *   defaults: the request goes to the host with the headers it has. These are browser concerns
 *   that server-side runtimes also leave out.
 * - `integrity` is not checked and `keepalive` has no effect.
 * - Responses have type `"basic"`, and `redirect: "manual"` returns the 3xx response itself
 *   (see `response.ts`).
 * - Network errors reject with `TypeError` whose `cause` is an `Error` naming the `wasi:http`
 *   `error-code`.
 * - Responses have no status message (`statusText` is `""`): `wasi:http` has no reason phrase.
 */
import { HttpClientRequest, sendHttpRequest } from "./internal/http-client.js";
import type { HttpClientResponse } from "./internal/http-client.js";
import type { AbortSignal } from "./abort.js";
import { BodyStreamSource, InnerBody, createBodyStream } from "./body.js";
import { headerListPairs } from "./headers.js";
import { Deferred } from "./internal/deferred.js";
import { parseUrl } from "./internal/url-hook.js";
import type { ParsedUrl } from "./internal/url-hook.js";
import { Request, requestBody } from "./request.js";
import type { RequestInfo, RequestInit } from "./request.js";
import { Response, isNullBodyStatus, isRedirectStatus, networkResponse } from "./response.js";
import {
  ReadableByteStreamController,
  ReadableStream,
  ReadableStreamDefaultReader,
  acquireReadableStreamDefaultReader,
} from "./streams/readable.js";
import type { ReadableStreamReadResult } from "./streams/readable.js";
import type { URL } from "./url.js";

/** The most redirects `fetch` follows before failing. */
const MAX_REDIRECTS = 20;

/** Headers removed when a redirect turns the request into a body-less GET. */
const REQUEST_BODY_HEADERS: string[] = [
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
];

/**
 * A byte source over the host's response body that errors when the fetch is aborted.
 */
class ResponseBodySource extends BodyStreamSource {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly signal: AbortSignal;
  private controller: ReadableByteStreamController | null = null;
  private finished: boolean = false;
  private readonly onAbort: () => void;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal) {
    super();
    this.reader = reader;
    this.signal = signal;
    this.onAbort = (): void => this.abort();
  }

  /**
   * Remember the controller and watch the signal.
   *
   * @param controller - The stream's controller.
   */
  override start(controller: ReadableByteStreamController): void {
    this.controller = controller;
    this.signal._addAlgorithm(this.onAbort);
  }

  /**
   * Forward the next chunk from the host, or close.
   *
   * @param controller - The stream's controller.
   */
  override async pull(controller: ReadableByteStreamController): Promise<void> {
    // Empty chunks are skipped: a pull that neither enqueues nor closes would leave the pending
    // read waiting forever.
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await this.reader.read();
      } catch (e) {
        this.finish();
        if (!this.signal.aborted) {
          controller.error(new TypeError("Failed to read the response body", { cause: e }));
        }
        return;
      }
      if (this.finished) {
        return;
      }
      if (result.done || result.value === undefined) {
        this.finish();
        controller.close();
        return;
      }
      if (result.value.length > 0) {
        controller.enqueue(result.value);
        return;
      }
    }
  }

  /**
   * The consumer canceled: cancel the host's stream.
   *
   * @param reason - The cancellation reason (any value).
   */
  override async cancel(reason: unknown): Promise<void> {
    this.finish();
    await this.reader.cancel(reason);
  }

  /** Error the stream with the signal's reason and cancel the host's stream. */
  private abort(): void {
    if (this.finished) {
      return;
    }
    this.finish();
    const reason: unknown = this.signal.reason;
    if (this.controller !== null) {
      this.controller.error(reason);
    }
    this.reader.cancel(reason).catch(ignore);
  }

  /** Stop watching the signal. */
  private finish(): void {
    this.finished = true;
    this.signal._removeAlgorithm(this.onAbort);
  }
}

/** Swallow a rejection that nobody can observe. */
function ignore(): void {}

/**
 * The value of the first header with this name.
 *
 * @param pairs - Header pairs.
 * @param lowerName - The lowercase header name.
 * @returns The value, or `null`.
 */
function findHeader(pairs: string[][], lowerName: string): string | null {
  for (const pair of pairs) {
    if ((pair[0] ?? "").toLowerCase() === lowerName) {
      return pair[1] ?? "";
    }
  }
  return null;
}

/**
 * A URL's origin, for the cross-origin check on redirects.
 *
 * @param url - The parsed URL.
 * @returns `scheme://host[:port]`.
 */
function originOf(url: ParsedUrl): string {
  return url.protocol + "//" + url.host;
}

/**
 * The URL without its fragment.
 *
 * @param href - The serialized URL.
 * @returns The URL up to any `#`.
 */
function withoutFragment(href: string): string {
  const hash = href.indexOf("#");
  return hash < 0 ? href : href.substring(0, hash);
}

/**
 * Cancel a stream, ignoring failures.
 *
 * @param stream - The stream, or `null`.
 * @param reason - The reason (any value).
 */
function discard(stream: ReadableStream<Uint8Array> | null, reason: unknown): void {
  if (stream === null || stream.locked) {
    return;
  }
  stream.cancel(reason).catch(ignore);
}

/**
 * Send one exchange, rejecting early if the signal aborts.
 *
 * @param request - The exchange to send.
 * @param signal - The fetch's signal.
 * @returns The host's response.
 * @throws (rejects) the signal's reason on abort, or `TypeError` on a network error.
 */
async function sendOnce(
  request: HttpClientRequest,
  signal: AbortSignal,
): Promise<HttpClientResponse> {
  const aborted = new Deferred<HttpClientResponse>();
  const onAbort = (): void => aborted.reject(signal.reason);
  signal._addAlgorithm(onAbort);
  try {
    const sent = sendHttpRequest(request);
    return await Promise.race([sent, aborted.promise]);
  } catch (e) {
    if (signal.aborted) {
      throw signal.reason;
    }
    throw new TypeError("fetch failed", { cause: e });
  } finally {
    signal._removeAlgorithm(onAbort);
  }
}

/**
 * Fetch a resource over HTTP.
 *
 * @param input - An absolute URL (a string or a `URL`), or a `Request`.
 * @param init - Request options, as for `new Request()`.
 * @returns The response, once its status and headers have arrived.
 * @throws (rejects) TypeError for an invalid request or a network error; the signal's reason if
 *   aborted.
 */
export async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const signal = request.signal;
  let body: InnerBody | null = requestBody(request);

  if (signal.aborted) {
    discard(body === null ? null : body.stream, signal.reason);
    throw signal.reason;
  }

  let method = request.method;
  let headers = headerListPairs(request.headers);
  const urlList: string[] = [request.url];
  let current = parseUrl(request.url, null);

  for (let redirects = 0; ; redirects++) {
    if (current === null || (current.protocol !== "http:" && current.protocol !== "https:")) {
      discard(body === null ? null : body.stream, undefined);
      throw new TypeError(`fetch failed: unsupported URL "${urlList[urlList.length - 1] ?? ""}"`);
    }

    const outgoing = new HttpClientRequest(
      method,
      withoutFragment(current.href),
      headers,
      body === null ? null : body.stream,
      body === null ? null : body.length,
      signal,
    );
    const received = await sendOnce(outgoing, signal);

    // A redirect, unless the caller asked to see redirects as they are.
    const location = isRedirectStatus(received.status)
      ? findHeader(received.headers, "location")
      : null;
    if (location !== null && request.redirect !== "manual") {
      discard(received.body, undefined);
      if (request.redirect === "error") {
        throw new TypeError('fetch failed: redirect with redirect mode "error"');
      }
      if (redirects + 1 > MAX_REDIRECTS) {
        throw new TypeError("fetch failed: too many redirects");
      }

      const next = parseUrl(location, current.href);
      if (next === null) {
        throw new TypeError(`fetch failed: invalid redirect location "${location}"`);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new TypeError("fetch failed: redirect to a non-HTTP URL");
      }
      if (next.username !== "" || next.password !== "") {
        throw new TypeError("fetch failed: redirect URL includes credentials");
      }
      if (received.status !== 303 && body !== null && body.source === null) {
        throw new TypeError("fetch failed: can't follow a redirect with a streamed request body");
      }

      // 301/302 after POST, and 303 after anything but GET/HEAD, become a body-less GET.
      if (
        ((received.status === 301 || received.status === 302) && method === "POST") ||
        (received.status === 303 && method !== "GET" && method !== "HEAD")
      ) {
        method = "GET";
        body = null;
        headers = headers.filter(
          (pair) => REQUEST_BODY_HEADERS.indexOf((pair[0] ?? "").toLowerCase()) < 0,
        );
      }
      if (originOf(next) !== originOf(current)) {
        headers = headers.filter((pair) => (pair[0] ?? "").toLowerCase() !== "authorization");
      }

      // Resend the body from its source.
      if (body !== null && body.source !== null) {
        body = new InnerBody(body.source(), body.source, body.length);
      }

      // A location without a fragment keeps the current one.
      const href =
        next.hash === "" && current.hash !== "" && !location.includes("#")
          ? next.href + current.hash
          : next.href;
      urlList.push(href);
      current = parseUrl(href, null);
      continue;
    }

    // The final response.
    let responseBody: InnerBody | null = null;
    if (received.body !== null) {
      if (method === "HEAD" || isNullBodyStatus(received.status)) {
        discard(received.body, undefined);
      } else {
        const reader = acquireReadableStreamDefaultReader(received.body);
        responseBody = new InnerBody(
          createBodyStream(new ResponseBodySource(reader, signal)),
          null,
          null,
        );
      }
    }
    return networkResponse(
      received.status,
      received.statusText,
      received.headers,
      responseBody,
      urlList,
    );
  }
}
