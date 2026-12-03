/**
 * One HTTP exchange for `fetch`, on `wasi:http/client@0.3.0`.
 *
 * `fetch` builds an {@link HttpClientRequest} from a `Request`, sends it with
 * {@link sendHttpRequest}, and builds a `Response` from the {@link HttpClientResponse}. Redirects
 * are followed by `fetch` itself: `sendHttpRequest` performs exactly one exchange and returns 3xx
 * responses as they are (as `wasi:http` does).
 */
import { send } from "wasi:http/client@0.3.0";
import { Request as WasiRequest, Response as WasiResponse } from "wasi:http/types@0.3.0";

import type { AbortSignal } from "../abort.js";
import type { ReadableStream } from "../streams/readable.js";
import {
  OutgoingBody,
  fromFields,
  httpError,
  ignoreFuture,
  incomingBody,
  toError,
  toFields,
  toMethod,
} from "./http.js";
import { cancelCall } from "./wit.js";

/** An absolute `http:` or `https:` URL, split into scheme, authority (with any userinfo) and rest. */
const URL_PARTS = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^#]*)/;

/** One outgoing HTTP request, as `fetch` hands it to `sendHttpRequest`. */
export class HttpClientRequest {
  /** The method, already normalized (for example `"GET"`). */
  readonly method: string;
  /** The absolute URL, without a fragment. */
  readonly url: string;
  /** Header name-value pairs, in order; names keep the casing they were given. */
  readonly headers: string[][];
  /** The request body, or `null` for none. */
  readonly body: ReadableStream<Uint8Array> | null;
  /** The body's length in bytes, if known in advance, or `null`. */
  readonly bodyLength: number | null;
  /** Aborts the exchange: the send rejects and stops reading `body`. */
  readonly signal: AbortSignal;

  constructor(
    method: string,
    url: string,
    headers: string[][],
    body: ReadableStream<Uint8Array> | null,
    bodyLength: number | null,
    signal: AbortSignal,
  ) {
    this.method = method;
    this.url = url;
    this.headers = headers;
    this.body = body;
    this.bodyLength = bodyLength;
    this.signal = signal;
  }
}

/** The host's response to one {@link HttpClientRequest}. */
export class HttpClientResponse {
  /** The status code. */
  readonly status: number;
  /** The reason phrase; always `""`, since `wasi:http` has none. */
  readonly statusText: string;
  /** Header name-value pairs, in order. */
  readonly headers: string[][];
  /** The response body, or `null` for none. */
  readonly body: ReadableStream<Uint8Array> | null;

  constructor(
    status: number,
    statusText: string,
    headers: string[][],
    body: ReadableStream<Uint8Array> | null,
  ) {
    this.status = status;
    this.statusText = statusText;
    this.headers = headers;
    this.body = body;
  }
}

/**
 * Perform one HTTP exchange with `wasi:http/client.send`. Doesn't follow redirects.
 *
 * @param request - The request.
 * @returns The response, once its status and headers have arrived; its body streams.
 * @throws (rejects) an `Error` naming the `wasi:http` `error-code` on failure, or when aborted.
 */
export async function sendHttpRequest(request: HttpClientRequest): Promise<HttpClientResponse> {
  const parts = URL_PARTS.exec(request.url);
  if (parts === null) {
    throw new Error(`unsupported URL: ${request.url}`);
  }
  const scheme = (parts[1] ?? "").toLowerCase();
  const authority = (parts[2] ?? "").replace(/^.*@/, "");
  const pathWithQuery = parts[3] === undefined || parts[3] === "" ? "/" : parts[3];

  // Add `Content-Length` for bodies of known length, as HTTP-network fetch does.
  const headers = request.headers.slice();
  const hasLength = headers.some((pair) => (pair[0] ?? "").toLowerCase() === "content-length");
  if (request.bodyLength !== null && !hasLength) {
    headers.push(["content-length", String(request.bodyLength)]);
  }

  const body = new OutgoingBody(request.body);
  const [wasiRequest, transmitted] = WasiRequest.new(
    toFields(headers),
    body.contents,
    body.trailers,
    undefined,
  );
  ignoreFuture(transmitted);
  try {
    wasiRequest.setMethod(toMethod(request.method));
    wasiRequest.setScheme(
      scheme === "https"
        ? { tag: "HTTPS" }
        : scheme === "http"
          ? { tag: "HTTP" }
          : { tag: "other", val: scheme },
    );
    wasiRequest.setAuthority(authority);
    wasiRequest.setPathWithQuery(pathWithQuery);
  } catch (e) {
    body.abort(toError(e));
    throw httpError(toError(e), "building the HTTP request");
  }

  const signal = request.signal;
  const pending = send(wasiRequest);
  const onAbort = (): void => {
    body.abort(toError(signal.reason));
    cancelCall(pending);
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort);
  }

  let wasiResponse: WasiResponse;
  try {
    wasiResponse = await pending;
  } catch (e) {
    body.abort(toError(e));
    throw httpError(toError(e), "HTTP request");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }

  const status = wasiResponse.getStatusCode();
  const responseHeaders = fromFields(wasiResponse.getHeaders());
  const responseBody = incomingBody((res) => WasiResponse.consumeBody(wasiResponse, res));
  return new HttpClientResponse(status, "", responseHeaders, responseBody);
}
