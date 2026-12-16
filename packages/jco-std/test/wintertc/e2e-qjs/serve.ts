/**
 * Test helper for the `http` fixture: builds a `wasi:http/handler@0.3.0` export from a fetch-style
 * request handler, using the WinterTC `Request`, `Response` and the body plumbing that `fetch`
 * uses.
 *
 * The request body streams in as the handler reads it, and the response body keeps streaming
 * after the handler returns. Under `wasmtime serve`, work still pending when the export returns
 * (timers, bodies, console output) runs to completion.
 */
import { Request as WasiRequest, Response as WasiResponse } from "wasi:http/types@0.3.0";
import type { Scheme } from "wasi:http/types@0.3.0";

import { writeConsoleError } from "../../../src/wintertc/internal/console-output.js";
import type { Method } from "wasi:http/types@0.3.0";

import {
  OutgoingBody,
  fromFields,
  ignoreFuture,
  incomingBody,
  toFields,
} from "../../../src/wintertc/internal/http.js";
import { Request } from "../../../src/wintertc/request.js";
import { Response } from "../../../src/wintertc/response.js";

/**
 * The method name of a `method` variant.
 *
 * @param method - The variant.
 * @returns The method, for example `"GET"`.
 */
function fromMethod(method: Method): string {
  return method.tag === "other" ? method.val : method.tag.toUpperCase();
}

/** A request handler: the function a `wasi:http/handler` export runs for each request. */
export type FetchHandler = (request: Request) => Response | Promise<Response>;

/** The `wasi:http/handler@0.3.0` export that `serve()` builds. */
export interface HttpHandler {
  /**
   * Handle one request.
   *
   * @param request - The incoming request.
   * @returns The response.
   */
  handle(request: WasiRequest): Promise<WasiResponse>;
}

/**
 * Build a `Request` from an incoming `wasi:http` request.
 *
 * @param incoming - The request; its body is consumed.
 * @returns The request.
 */
function toRequest(incoming: WasiRequest): Request {
  const method = fromMethod(incoming.getMethod());
  const headers = fromFields(incoming.getHeaders());
  const scheme: Scheme | undefined = incoming.getScheme();
  const schemeName =
    scheme === undefined ? "http" : scheme.tag === "other" ? scheme.val : scheme.tag.toLowerCase();
  let authority = incoming.getAuthority();
  if (authority === undefined || authority === "") {
    const host = headers.find((pair) => (pair[0] ?? "").toLowerCase() === "host");
    authority = host === undefined ? "localhost" : (host[1] ?? "localhost");
  }
  const path = incoming.getPathWithQuery() ?? "/";
  const url = `${schemeName}://${authority}${path}`;

  // GET and HEAD requests can't have a body in `Request`; theirs is left unread.
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  const body = incomingBody((res) => WasiRequest.consumeBody(incoming, res));
  return new Request(url, { method, headers, body, duplex: "half" });
}

/**
 * Build an outgoing `wasi:http` response from a `Response`. The body keeps streaming after this
 * returns.
 *
 * @param response - The response.
 * @returns The `wasi:http` response.
 */
function toWasiResponse(response: Response): WasiResponse {
  const pairs: string[][] = [];
  response.headers.forEach((value, name) => {
    pairs.push([name, value]);
  });
  const body = new OutgoingBody(response.body);
  const [wasiResponse, transmitted] = WasiResponse.new(
    toFields(pairs),
    body.contents,
    body.trailers,
  );
  ignoreFuture(transmitted);
  wasiResponse.setStatusCode(response.status);
  return wasiResponse;
}

/**
 * Build a `wasi:http/handler@0.3.0` export from a request handler. A handler that throws (or
 * rejects) gets a 500 response, and the error is written to stderr.
 *
 * @param handler - Called for each request.
 * @returns The object to export as `handler`.
 */
export function serve(handler: FetchHandler): HttpHandler {
  return {
    async handle(incoming: WasiRequest): Promise<WasiResponse> {
      let response: Response;
      try {
        response = await handler(toRequest(incoming));
      } catch (e) {
        writeConsoleError(e);
        response = new Response("Internal Server Error", { status: 500 });
      }
      return toWasiResponse(response);
    },
  };
}
