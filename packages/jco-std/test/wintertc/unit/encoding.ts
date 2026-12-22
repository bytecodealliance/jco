import { describe, expect, test } from "vitest";

import { getEncoding, TextDecoder, TextEncoder } from "../../../src/wintertc/encoding.js";

describe("TextEncoder", () => {
  test("encodes UTF-8, replacing lone surrogates", () => {
    const encoder = new TextEncoder();
    expect(encoder.encoding).toBe("utf-8");
    expect(Array.from(encoder.encode("a€😀"))).toEqual([
      0x61, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80,
    ]);
    expect(Array.from(encoder.encode("\ud800x"))).toEqual([0xef, 0xbf, 0xbd, 0x78]);
    expect(encoder.encode().length).toBe(0);
  });

  test("encodeInto never splits a code point", () => {
    const encoder = new TextEncoder();
    const destination = new Uint8Array(5);
    expect(encoder.encodeInto("a😀b", destination)).toEqual({ read: 3, written: 5 });
    const small = new Uint8Array(4);
    expect(encoder.encodeInto("ab€", small)).toEqual({ read: 2, written: 2 });
  });
});

describe("TextDecoder", () => {
  test("labels", () => {
    expect(getEncoding(" UTF8\n")).toBe("UTF-8");
    expect(getEncoding("latin1")).toBe("windows-1252");
    expect(getEncoding("bogus")).toBe(null);
    expect(new TextDecoder("unicode-1-1-utf-8").encoding).toBe("utf-8");
    expect(() => new TextDecoder("bogus")).toThrow(RangeError);
    expect(() => new TextDecoder("iso-2022-kr")).toThrow(RangeError);
  });

  test("decodes, replacing malformed sequences", () => {
    const decoder = new TextDecoder();
    expect(decoder.decode(new Uint8Array([0x61, 0xe2, 0x82, 0xac]))).toBe("a€");
    expect(decoder.decode(new Uint8Array([0xff, 0x61, 0xe2, 0x82]))).toBe("�a�");
    expect(decoder.decode(new Uint8Array([0xed, 0xa0, 0x80]))).toBe("���");
    expect(decoder.decode()).toBe("");
    expect(decoder.decode(new Uint8Array([0x61, 0x62]).buffer)).toBe("ab");
    expect(decoder.decode(new DataView(new Uint8Array([0x63]).buffer))).toBe("c");
  });

  test("accepts shared buffers and rejects other values", () => {
    const decoder = new TextDecoder();
    const shared = new SharedArrayBuffer(2);
    new Uint8Array(shared).set([0x68, 0x69]);
    expect(decoder.decode(shared)).toBe("hi");
    expect(decoder.decode(new Uint8Array(shared, 1))).toBe("i");
    expect(() => decoder.decode(null as unknown as ArrayBuffer)).toThrow(TypeError);
    expect(() => decoder.decode("ab" as unknown as ArrayBuffer)).toThrow(TypeError);
  });

  test("converts labels and text to strings and has class strings", () => {
    expect(() => new TextDecoder(Symbol("s") as unknown as string)).toThrow(TypeError);
    expect(Array.from(new TextEncoder().encode(12 as unknown as string))).toEqual([0x31, 0x32]);
    expect(() => new TextEncoder().encode(Symbol("s") as unknown as string)).toThrow(TypeError);
    expect(Object.prototype.toString.call(new TextEncoder())).toBe("[object TextEncoder]");
    expect(Object.prototype.toString.call(new TextDecoder())).toBe("[object TextDecoder]");
  });

  test("decodes text longer than one string-building chunk", () => {
    const text = "a€😀é".repeat(3000) + "plain ASCII ".repeat(1000) + "😀";
    expect(new TextDecoder().decode(new TextEncoder().encode(text))).toBe(text);
  });

  test("rejects options that aren't objects and exposes no internal state", () => {
    expect(() => new TextDecoder("utf-8", 5 as unknown as object)).toThrow(TypeError);
    expect(() => new TextDecoder().decode(undefined, 5 as unknown as object)).toThrow(TypeError);
    expect(new TextDecoder("utf-8", null as unknown as undefined).fatal).toBe(false);
    expect(Object.keys(new TextDecoder())).toEqual([]);
  });

  test("BOM handling", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect(new TextDecoder().decode(bytes)).toBe("a");
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)).toBe("﻿a");
    const streaming = new TextDecoder();
    expect(streaming.decode(new Uint8Array([0xef, 0xbb]), { stream: true })).toBe("");
    expect(streaming.decode(new Uint8Array([0xbf, 0xef, 0xbb, 0xbf]))).toBe("﻿");
  });

  test("streaming keeps partial sequences", () => {
    const decoder = new TextDecoder();
    expect(decoder.decode(new Uint8Array([0xf0, 0x9f]), { stream: true })).toBe("");
    expect(decoder.decode(new Uint8Array([0x98, 0x80]), { stream: true })).toBe("😀");
    expect(decoder.decode(new Uint8Array([0xe2]), { stream: true })).toBe("");
    expect(decoder.decode()).toBe("�");
  });

  test("fatal mode throws TypeError", () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    expect(decoder.fatal).toBe(true);
    expect(() => decoder.decode(new Uint8Array([0xc0]))).toThrow(TypeError);
    expect(decoder.decode(new Uint8Array([0x41]))).toBe("A");
    expect(() => decoder.decode(new Uint8Array([0xe2, 0x82]))).toThrow(TypeError);
  });
});
