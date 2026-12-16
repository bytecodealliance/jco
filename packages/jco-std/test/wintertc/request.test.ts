import { describe, expect, test } from "vitest";

import { AbortController } from "../../src/wintertc/abort.js";
import { Request } from "../../src/wintertc/request.js";
import {
  ReadableStream,
  ReadableStreamDefaultController,
} from "../../src/wintertc/streams/readable.js";
import type { UnderlyingDefaultSource } from "../../src/wintertc/streams/readable.js";
import { Blob } from "../../src/wintertc/blob.js";
import { FormData } from "../../src/wintertc/form-data.js";
import { URL } from "../../src/wintertc/url.js";
import { URLSearchParams } from "../../src/wintertc/url-search-params.js";
import { utf8Encode } from "../../src/wintertc/internal/utf8.js";

/** A source that emits one chunk. */
class OneChunk implements UnderlyingDefaultSource<Uint8Array> {
  start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    controller.enqueue(utf8Encode("streamed"));
    controller.close();
  }
}

describe("Request", () => {
  test("defaults", () => {
    const request = new Request("HTTPS://Example.com/a/../b#frag");
    expect(request.url).toBe("https://example.com/b#frag");
    expect(request.method).toBe("GET");
    expect(request.mode).toBe("cors");
    expect(request.credentials).toBe("same-origin");
    expect(request.cache).toBe("default");
    expect(request.redirect).toBe("follow");
    expect(request.referrer).toBe("about:client");
    expect(request.referrerPolicy).toBe("");
    expect(request.destination).toBe("");
    expect(request.integrity).toBe("");
    expect(request.keepalive).toBe(false);
    expect(request.duplex).toBe("half");
    expect(request.body).toBeNull();
    expect(request.signal.aborted).toBe(false);
  });

  test("rejects invalid URLs, methods and enum values", () => {
    expect(() => new Request("/relative")).toThrow(TypeError);
    expect(() => new Request("https://user:pass@example.com/")).toThrow(TypeError);
    expect(() => new Request("https://example.com/", { method: "CONNECT" })).toThrow(TypeError);
    expect(() => new Request("https://example.com/", { method: "bad method" })).toThrow(TypeError);
    expect(() => new Request("https://example.com/", { mode: "navigate" })).toThrow(TypeError);
    expect(() => new Request("https://example.com/", { redirect: "nope" as "follow" })).toThrow(
      TypeError,
    );
    expect(() => new Request("https://example.com/", { cache: "only-if-cached" })).toThrow(
      TypeError,
    );
    expect(() => new Request("https://example.com/", { body: "x" })).toThrow(TypeError);
    expect(() => new Request("https://example.com/", { method: "HEAD", body: "x" })).toThrow(
      TypeError,
    );
  });

  test("normalizes standard methods only", () => {
    expect(new Request("https://example.com/", { method: "post" }).method).toBe("POST");
    expect(new Request("https://example.com/", { method: "patch" }).method).toBe("patch");
  });

  test("bodies and content types", async () => {
    const request = new Request("https://example.com/", { method: "POST", body: "hi" });
    expect(request.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(await request.text()).toBe("hi");
    expect(request.bodyUsed).toBe(true);

    const params = new Request("https://example.com/", {
      method: "POST",
      body: new URLSearchParams("a=b c"),
    });
    expect(params.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded;charset=UTF-8",
    );
    expect(await params.text()).toBe("a=b+c");
  });

  test("Blob, BufferSource and FormData bodies", async () => {
    const blob = new Request("https://example.com/", {
      method: "POST",
      body: new Blob(["b"], { type: "text/x-blob" }),
    });
    expect(blob.headers.get("content-type")).toBe("text/x-blob");
    expect(await blob.text()).toBe("b");

    const bytes = new Request("https://example.com/", {
      method: "POST",
      body: new Uint8Array([0x68, 0x69]),
    });
    expect(bytes.headers.get("content-type")).toBeNull();
    expect(await bytes.text()).toBe("hi");
    expect(
      await new Request("https://example.com/", {
        method: "POST",
        body: new Uint8Array([0x6f]).buffer,
      }).text(),
    ).toBe("o");

    const form = new FormData();
    form.append("k", "v");
    const multipart = new Request("https://example.com/", { method: "POST", body: form });
    expect((await multipart.formData()).get("k")).toBe("v");
  });

  test("accepts a URL as input", () => {
    expect(new Request(new URL("https://example.com/a?b")).url).toBe("https://example.com/a?b");
  });

  test("json resolves to the parsed value, and toStringTag", async () => {
    const request = new Request("https://example.com/", { method: "POST", body: "[1]" });
    expect(await request.json()).toEqual([1]);
    expect(Object.prototype.toString.call(request)).toBe("[object Request]");
  });

  test("stream bodies need duplex", async () => {
    expect(
      () =>
        new Request("https://example.com/", {
          method: "POST",
          body: new ReadableStream<Uint8Array>(new OneChunk()),
        }),
    ).toThrow(TypeError);
    const request = new Request("https://example.com/", {
      method: "POST",
      body: new ReadableStream<Uint8Array>(new OneChunk()),
      duplex: "half",
    });
    expect(await request.text()).toBe("streamed");
  });

  test("copying a request moves its body", async () => {
    const original = new Request("https://example.com/", {
      method: "PUT",
      body: "payload",
      headers: { "x-a": "1" },
    });
    const copy = new Request(original, { headers: { "x-b": "2" } });
    expect(copy.method).toBe("PUT");
    expect(copy.headers.get("x-a")).toBeNull();
    expect(copy.headers.get("x-b")).toBe("2");
    expect(original.bodyUsed).toBe(true);
    expect(await copy.text()).toBe("payload");
    expect(() => new Request(original)).toThrow(TypeError);

    const plain = new Request(new Request("https://example.com/", { headers: { "x-c": "3" } }));
    expect(plain.headers.get("x-c")).toBe("3");
  });

  test("clone tees the body and follows the signal", async () => {
    const controller = new AbortController();
    const request = new Request("https://example.com/", {
      method: "POST",
      body: "data",
      signal: controller.signal,
    });
    const copy = request.clone();
    expect(await copy.text()).toBe("data");
    expect(await request.text()).toBe("data");
    controller.abort();
    expect(request.signal.aborted).toBe(true);
    expect(copy.signal.aborted).toBe(true);
  });

  test("referrer", () => {
    expect(new Request("https://example.com/", { referrer: "" }).referrer).toBe("");
    expect(new Request("https://example.com/", { referrer: "https://a.example/x" }).referrer).toBe(
      "https://a.example/x",
    );
  });
});

describe("Request copies", () => {
  test("new Request(request) leaves the source stream's chunks attached", async () => {
    const chunk = new Uint8Array([1, 2, 3]);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const original = new Request("https://example.com/", {
      method: "POST",
      body: source,
      duplex: "half",
    });
    const copy = new Request(original);
    const bytes = new Uint8Array(await copy.arrayBuffer());
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(chunk.buffer.detached).toBe(false);
    expect(chunk.byteLength).toBe(3);
  });

  test("a body stream that yields an empty chunk can still be read", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new Uint8Array([7]));
        controller.close();
      },
    });
    const original = new Request("https://example.com/", {
      method: "POST",
      body: source,
      duplex: "half",
    });
    const bytes = new Uint8Array(await new Request(original).arrayBuffer());
    expect(Array.from(bytes)).toEqual([7]);
  });
});
