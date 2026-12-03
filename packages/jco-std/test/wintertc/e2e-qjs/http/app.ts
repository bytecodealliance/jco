/**
 * A `wasi:http/service@0.3.0` handler. It reads the request body, `fetch`es the URL in the
 * `x-upstream` header with a POST of that body, and answers with a streamed response: what the
 * upstream returned, then three chunks produced on timers. A request to `/fail` fetches an
 * unreachable URL, and one to `/abort` fetches the upstream's `/slow` with a 100 ms
 * `AbortSignal.timeout`; both report the error. A request to `/cancel-body` cancels a response
 * body that is still streaming. A request to `/cleared-timers` sets and clears long timers, and
 * one to `/uncancelled-wait` starts a long host wait it never cancels.
 */
import {
  AbortSignal,
  ReadableStream,
  Response,
  TextEncoder,
  URL,
  clearInterval,
  clearTimeout,
  console,
  fetch,
  setInterval,
  setTimeout,
} from "../../../../src/wintertc/index.js";
import type { ReadableStreamDefaultController } from "../../../../src/wintertc/index.js";
import { serve } from "../serve.js";

/**
 * Resolve after `ms` milliseconds.
 *
 * @param ms - The delay.
 * @returns A promise that resolves after the delay.
 */
function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}

export const handler = serve(async (request) => {
  const encoder = new TextEncoder();
  const url = new URL(request.url);

  if (url.pathname === "/fail") {
    try {
      await fetch("http://127.0.0.1:1/unreachable");
      return new Response("unexpected success\n", { status: 500 });
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      const cause = error.cause instanceof Error ? error.cause.message : "none";
      return new Response(`fetch failed: ${error.name}; cause: ${cause}\n`, { status: 502 });
    }
  }

  if (url.pathname === "/cleared-timers") {
    // Long timers that are cleared, around a short one that replaces the armed wait and fires.
    const timeout = setTimeout(() => console.log("cleared timeout ran"), 5000);
    const interval = setInterval(() => console.log("cleared interval ran"), 5000);
    await delay(10);
    clearTimeout(timeout);
    clearInterval(interval);
    return new Response("cleared\n");
  }

  if (url.pathname === "/uncancelled-wait") {
    // A host wait that is never cancelled keeps the instance running after the response.
    void new Promise<void>((resolve) => setTimeout(resolve, 5000));
    return new Response("waiting\n");
  }

  const upstreamUrl = request.headers.get("x-upstream");
  if (upstreamUrl === null) {
    return new Response("missing x-upstream\n", { status: 400 });
  }

  if (url.pathname === "/abort") {
    try {
      await fetch(new URL("/slow", upstreamUrl).href, {
        method: "POST",
        body: "slow?",
        signal: AbortSignal.timeout(100),
      });
      return new Response("unexpected success\n", { status: 500 });
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      return new Response(`fetch aborted: ${error.name}\n`, { status: 504 });
    }
  }

  if (url.pathname === "/cancel-body") {
    // The upstream's `/stall` sends part of a body and then stalls; stop reading after one chunk.
    const stalled = await fetch(new URL("/stall", upstreamUrl).href);
    const reader = stalled.body?.getReader();
    const first = await reader?.read();
    await reader?.cancel(new Error("enough"));
    const length = first?.value?.length ?? 0;
    return new Response(`read ${length} bytes, then canceled\n`, { status: 200 });
  }

  // Send the request body upstream, uppercased, as a stream of unknown length.
  const incoming = (await request.text()).toUpperCase();
  const half = Math.floor(incoming.length / 2);
  const parts = [incoming.slice(0, half), incoming.slice(half)];
  const upload = new ReadableStream<Uint8Array>({
    pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
      const part = parts.shift();
      if (part === undefined) {
        controller.close();
      } else {
        controller.enqueue(encoder.encode(part));
      }
    },
  });
  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: { "content-type": "text/plain", "x-from-guest": "yes" },
    body: upload,
    duplex: "half",
  });
  const upstreamText = await upstream.text();
  console.log(`guest: ${request.method} ${url.pathname} -> upstream ${upstream.status}`);

  // The body keeps streaming after the handler returns the response.
  let step = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      if (step === 0) {
        controller.enqueue(
          encoder.encode(`method: ${request.method}\nupstream status: ${upstream.status}\n`),
        );
        controller.enqueue(encoder.encode(`upstream says: ${upstreamText}\n`));
      } else if (step <= 3) {
        await delay(100);
        controller.enqueue(encoder.encode(`chunk ${step}\n`));
      } else {
        controller.close();
      }
      step++;
    },
  });
  return new Response(body, {
    status: 201,
    headers: {
      "content-type": "text/plain",
      "x-upstream-header": upstream.headers.get("x-upstream-header") ?? "missing",
    },
  });
});
