import { describe, expect, test } from "vitest";

import { Blob } from "../../src/wintertc/blob.js";
import { Response } from "../../src/wintertc/response.js";
import { File, FormData } from "../../src/wintertc/index.js";
import {
  ReadableStream,
  ReadableStreamDefaultController,
} from "../../src/wintertc/streams/readable.js";
import type { UnderlyingDefaultSource } from "../../src/wintertc/streams/readable.js";
import { utf8Encode } from "../../src/wintertc/internal/utf8.js";

/** A source that emits fixed chunks. */
class ChunkSource implements UnderlyingDefaultSource<Uint8Array> {
  constructor(private readonly chunks: string[]) {}

  start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    for (const chunk of this.chunks) {
      controller.enqueue(utf8Encode(chunk));
    }
    controller.close();
  }
}

describe("Response", () => {
  test("defaults", async () => {
    const response = new Response();
    expect(response.status).toBe(200);
    expect(response.ok).toBe(true);
    expect(response.statusText).toBe("");
    expect(response.type).toBe("default");
    expect(response.url).toBe("");
    expect(response.redirected).toBe(false);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
  });

  test("string bodies set Content-Type and read back", async () => {
    const response = new Response("héllo", {
      status: 201,
      statusText: "Created",
      headers: { "X-A": "1" },
    });
    expect(response.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(response.headers.get("x-a")).toBe("1");
    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe("héllo");
    expect(response.bodyUsed).toBe(true);
    await expect(response.text()).rejects.toThrow(TypeError);
  });

  test("explicit Content-Type wins", () => {
    const response = new Response("x", { headers: [["content-type", "text/html"]] });
    expect(response.headers.get("content-type")).toBe("text/html");
  });

  test("stream bodies", async () => {
    const response = new Response(new ReadableStream<Uint8Array>(new ChunkSource(["a", "b", "c"])));
    expect(response.headers.has("content-type")).toBe(false);
    expect(await response.text()).toBe("abc");
  });

  test("reading methods", async () => {
    expect(await new Response('{"a":[1,2]}').json()).toEqual({ a: [1, 2] });
    expect(Array.from(await new Response("ab").bytes())).toEqual([97, 98]);
    expect(new Uint8Array(await new Response("ab").arrayBuffer())).toEqual(
      new Uint8Array([97, 98]),
    );
    const blob = await new Response("ab", {
      headers: { "content-type": "Text/Plain; Charset=utf-8" },
    }).blob();
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("text/plain;charset=utf-8");
    expect(await blob.text()).toBe("ab");
    expect(await new Response("﻿bom").text()).toBe("bom");
    await expect(new Response("{").json()).rejects.toThrow(SyntaxError);
  });

  test("validates status, status text and null-body statuses", () => {
    expect(() => new Response(null, { status: 199 })).toThrow(RangeError);
    expect(() => new Response(null, { status: 600 })).toThrow(RangeError);
    expect(() => new Response(null, { statusText: "bad\n" })).toThrow(TypeError);
    expect(() => new Response("x", { status: 204 })).toThrow(TypeError);
    expect(new Response(null, { status: 204 }).status).toBe(204);
  });

  test("clone tees the body", async () => {
    const response = new Response("data");
    const copy = response.clone();
    expect(await response.text()).toBe("data");
    expect(await copy.text()).toBe("data");
    expect(() => response.clone()).toThrow(TypeError);
  });

  test("Response.error", () => {
    const response = Response.error();
    expect(response.type).toBe("error");
    expect(response.status).toBe(0);
    expect(() => response.headers.set("a", "b")).toThrow(TypeError);
  });

  test("has a toStringTag", () => {
    expect(Object.prototype.toString.call(new Response())).toBe("[object Response]");
  });

  test("Response.redirect", () => {
    const response = Response.redirect("https://example.com/a b", 301);
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://example.com/a%20b");
    expect(() => response.headers.set("a", "b")).toThrow(TypeError);
    expect(Response.redirect("https://example.com/").status).toBe(302);
    expect(() => Response.redirect("https://example.com/", 200)).toThrow(RangeError);
    expect(() => Response.redirect("/relative")).toThrow(TypeError);
  });

  test("Response.json", async () => {
    const response = Response.json({ ok: true }, { status: 202, headers: { "x-b": "2" } });
    expect(response.status).toBe(202);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("x-b")).toBe("2");
    expect(await response.json()).toEqual({ ok: true });
    expect(() => Response.json(undefined)).toThrow(TypeError);
  });

  test("reading is not intercepted by Object.prototype.then", async () => {
    const proto = Object.prototype as { then?: unknown };
    proto.then = function then(this: { done?: boolean }, resolve: (value: unknown) => void) {
      // Delete first, so the promise machinery below works normally again.
      delete proto.then;
      resolve({ done: false, value: utf8Encode("bye") });
    };
    try {
      expect(await new Response("hello").text()).toBe("hello");
    } finally {
      delete proto.then;
    }
  });

  test("an empty FormData has an empty body", async () => {
    const { FormData } = await import("../../src/wintertc/form-data.js");
    const response = new Response(new FormData());
    expect(response.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    expect(await response.text()).toBe("");
  });
});

describe("Response bodies with empty parts", () => {
  test("a FormData body with an empty file can be read", async () => {
    const form = new FormData();
    form.append("empty", new File([], "empty.txt"));
    form.append("after", "x");
    const text = await new Response(form).text();
    expect(text).toContain('filename="empty.txt"');
    expect(text).toContain('name="after"');
  });
});

describe("status conversion", () => {
  test("statuses are converted as WebIDL unsigned short", () => {
    expect(new Response(null, { status: 200.5 }).status).toBe(200);
    expect(Response.redirect("https://example.com/", "301" as unknown as number).status).toBe(301);
  });
});
