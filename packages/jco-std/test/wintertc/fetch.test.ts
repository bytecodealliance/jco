// `fetch` over the component's real `wasi:http/client`, against scripted exchanges with the
// driver's Node peer (`component/peer.ts`): each reply is set up beforehand, and the peer records
// the requests it received.
import { describe, expect, test } from "vitest";

import { AbortController } from "../../src/wintertc/abort.js";
import { fetch } from "../../src/wintertc/fetch.js";
import { utf8Encode } from "../../src/wintertc/internal/utf8.js";
import {
  ReadableStream,
  ReadableStreamDefaultController,
} from "../../src/wintertc/streams/readable.js";
import type { UnderlyingDefaultSource } from "../../src/wintertc/streams/readable.js";
import { peerUrl, script } from "./component/peer-client.js";
import type { SeenRequest } from "./component/peer-client.js";

/** A body stream with fixed chunks. */
class Chunks implements UnderlyingDefaultSource<Uint8Array> {
  constructor(private readonly chunks: string[]) {}

  start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    for (const chunk of this.chunks) {
      controller.enqueue(utf8Encode(chunk));
    }
    controller.close();
  }
}

/**
 * Request headers with lowercase names, as compared by the tests.
 *
 * @param seen - A recorded request.
 * @returns Its headers.
 */
function headersOf(seen: SeenRequest | undefined): string[][] {
  return (seen?.headers ?? []).map(([name, value]) => [name.toLowerCase(), value]);
}

describe("fetch", () => {
  test("sends the request and builds the response", async () => {
    const exchange = await script([
      {
        status: 200,
        headers: [
          ["Content-Type", "text/plain"],
          ["X-Y", "1"],
          ["x-y", "2"],
        ],
        body: "hello",
      },
    ]);
    const response = await fetch(`${exchange.base()}/path?q#frag`, {
      method: "POST",
      body: "data",
      headers: { "x-req": "a" },
    });
    const [seen] = await exchange.seen();
    expect(seen?.method).toBe("POST");
    expect(seen?.path).toBe("/path?q");
    expect(seen?.body).toBe("data");
    expect(headersOf(seen)).toEqual([
      ["x-req", "a"],
      ["content-type", "text/plain;charset=UTF-8"],
    ]);
    expect(response.status).toBe(200);
    expect(response.type).toBe("basic");
    expect(response.url).toBe(`${exchange.base()}/path?q`);
    expect(response.redirected).toBe(false);
    expect(response.headers.get("x-y")).toBe("1, 2");
    expect(() => response.headers.set("a", "b")).toThrow(TypeError);
    expect(await response.text()).toBe("hello");
  });

  test("follows redirects, rewriting POST to GET on 302 and 303", async () => {
    const redirected = await script((self) => [
      { status: 302, headers: [["Location", "next"]], body: "moved" },
      // To the peer's other origin, which drops `authorization`.
      { status: 307, headers: [["Location", `${self.base("other")}/final`]] },
      { status: 200, body: "done" },
    ]);
    const response = await fetch(`${redirected.base()}/start`, {
      method: "POST",
      body: "x",
      headers: { authorization: "secret", "content-language": "en" },
    });
    const seen = await redirected.seen();
    expect(seen.map((request) => [request.method, request.path, request.body])).toEqual([
      ["POST", "/start", "x"],
      ["GET", "/next", ""],
      ["GET", "/final", ""],
    ]);
    expect(seen[2]?.port).not.toBe(seen[0]?.port);
    expect(headersOf(seen[1])).toEqual([["authorization", "secret"]]);
    expect(headersOf(seen[2])).toEqual([]);
    expect(response.redirected).toBe(true);
    expect(response.url).toBe(`${redirected.base("other")}/final`);
    expect(await response.text()).toBe("done");
  });

  test("307 resends a body with a source", async () => {
    const exchange = await script([
      { status: 307, headers: [["location", "again"]] },
      { status: 200, body: "ok" },
    ]);
    await fetch(`${exchange.base()}/first`, { method: "PUT", body: "again" });
    expect((await exchange.seen()).map((seen) => seen.body)).toEqual(["again", "again"]);
  });

  test("307 with a streamed body fails", async () => {
    const exchange = await script([{ status: 307, headers: [["location", "again"]] }]);
    const body = new ReadableStream<Uint8Array>(new Chunks(["s"]));
    await expect(
      fetch(`${exchange.base()}/`, { method: "POST", body, duplex: "half" }),
    ).rejects.toThrow(TypeError);
  });

  test("redirect modes", async () => {
    const manualExchange = await script([{ status: 301, headers: [["location", "x"]] }]);
    const manual = await fetch(`${manualExchange.base()}/`, { redirect: "manual" });
    expect(manual.status).toBe(301);
    expect(manual.headers.get("location")).toBe("x");

    const errorExchange = await script([{ status: 301, headers: [["location", "x"]] }]);
    await expect(fetch(`${errorExchange.base()}/`, { redirect: "error" })).rejects.toThrow(
      TypeError,
    );

    const loop = await script(
      Array.from({ length: 25 }, () => ({
        status: 302,
        headers: [["location", "loop"]] as [string, string][],
      })),
    );
    await expect(fetch(`${loop.base()}/loop`)).rejects.toThrow(/too many redirects/);
  });

  test("network errors become TypeError with the wasi:http error as cause", async () => {
    // Nothing listens on port 1.
    const error = await fetch("http://127.0.0.1:1/").catch((e: Error) => e);
    expect(error).toBeInstanceOf(TypeError);
    const cause = (error as TypeError).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(/connection-refused/);
  });

  test("an abort reason that isn't an Error is passed through", async () => {
    const controller = new AbortController();
    controller.abort("stop");
    await expect(fetch(`${peerUrl()}/`, { signal: controller.signal })).rejects.toBe("stop");
  });

  test("invalid input and unsupported schemes reject", async () => {
    await expect(fetch("not a url")).rejects.toThrow(TypeError);
    await expect(fetch("data:,hello")).rejects.toThrow(TypeError);
  });

  test("an already-aborted signal rejects with its reason", async () => {
    const exchange = await script([]);
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    await expect(fetch(`${exchange.base()}/`, { signal: controller.signal })).rejects.toBe(reason);
    expect((await exchange.seen()).length).toBe(0);
  });

  test("aborting while waiting for headers rejects", async () => {
    const exchange = await script([{ status: 200, hang: true }]);
    const controller = new AbortController();
    const pending = fetch(`${exchange.base()}/`, { signal: controller.signal });
    await expect.poll(async () => (await exchange.seen()).length).toBe(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  test("aborting while reading the body errors the stream", async () => {
    const exchange = await script([{ status: 200, body: "part", keepOpen: true }]);
    const controller = new AbortController();
    const response = await fetch(`${exchange.base()}/`, { signal: controller.signal });
    const reading = response.text();
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  });

  test("HEAD and null-body statuses have no body", async () => {
    const exchange = await script([
      { status: 200, body: "ignored" },
      { status: 204, body: "ignored" },
    ]);
    expect((await fetch(`${exchange.base()}/`, { method: "HEAD" })).body).toBeNull();
    expect((await fetch(`${exchange.base()}/`)).body).toBeNull();
  });
});

describe("outgoing body chunks", () => {
  test("a stream chunk that isn't a Uint8Array fails the fetch with TypeError", async () => {
    const exchange = await script([{ status: 200, body: "ok" }]);
    const body = new ReadableStream<Uint8Array>({
      start(controller: ReadableStreamDefaultController<Uint8Array>) {
        controller.enqueue(new ArrayBuffer(4) as unknown as Uint8Array);
        controller.close();
      },
    });
    await expect(
      fetch(`${exchange.base()}/upload`, { method: "POST", body, duplex: "half" }).then(
        (response) => response.text(),
      ),
    ).rejects.toThrow(TypeError);
  });
});
