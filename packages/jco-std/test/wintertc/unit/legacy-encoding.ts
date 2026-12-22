// Needs the components built: `node scripts/build-wintertc-components.mjs`.
import { describe, expect, test } from "vitest";

import { TextDecoder } from "../../../src/wintertc/encoding.js";

// Module scope is evaluated while the component is built, when imports can't be called.
const moduleScopeDecoder = new TextDecoder("latin1");

describe("TextDecoder with encodings other than UTF-8", () => {
  test("decodes single-byte encodings, resolving labels", () => {
    const decoder = new TextDecoder("latin1");
    expect(decoder.encoding).toBe("windows-1252");
    expect(decoder.decode(new Uint8Array([0x48, 0xe9, 0x80]))).toBe("Hé€");
    expect(new TextDecoder("koi8-r").decode(new Uint8Array([0xc1, 0xc2]))).toBe("аб");
  });

  test("can be constructed at module scope", () => {
    expect(moduleScopeDecoder.decode(new Uint8Array([0x80]))).toBe("€");
  });

  test("accepts any AllowSharedBufferSource", () => {
    const decoder = new TextDecoder("latin1");
    expect(decoder.decode(new Uint8Array([0xe9]).buffer)).toBe("é");
    const shared = new SharedArrayBuffer(1);
    new Uint8Array(shared)[0] = 0x80;
    expect(decoder.decode(shared)).toBe("€");
  });

  test("decodes multi-byte encodings", () => {
    expect(new TextDecoder("shift_jis").decode(new Uint8Array([0x82, 0xa0, 0x41]))).toBe("あA");
    expect(new TextDecoder("gbk").decode(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]))).toBe("你好");
    expect(new TextDecoder("euc-kr").decode(new Uint8Array([0xc7, 0xd1]))).toBe("한");
    expect(new TextDecoder("big5").decode(new Uint8Array([0xa4, 0xa4]))).toBe("中");
  });

  test("streams across chunk boundaries", () => {
    const decoder = new TextDecoder("shift_jis");
    expect(decoder.decode(new Uint8Array([0x82]), { stream: true })).toBe("");
    expect(decoder.decode(new Uint8Array([0xa0]), { stream: true })).toBe("あ");
    expect(decoder.decode()).toBe("");
  });

  test("flushes an incomplete sequence as U+FFFD", () => {
    const decoder = new TextDecoder("shift_jis");
    expect(decoder.decode(new Uint8Array([0x82]))).toBe("\ufffd");
    // The decoder starts afresh after a flush.
    expect(decoder.decode(new Uint8Array([0x41]))).toBe("A");
  });

  test("fatal decoders throw a TypeError on malformed input", () => {
    const decoder = new TextDecoder("shift_jis", { fatal: true });
    expect(() => decoder.decode(new Uint8Array([0x82]))).toThrow(TypeError);
    expect(decoder.decode(new Uint8Array([0x41]))).toBe("A");
    expect(() => new TextDecoder("euc-jp", { fatal: true }).decode(new Uint8Array([0x8e]))).toThrow(
      TypeError,
    );
  });

  test("UTF-16 removes its own byte order mark unless ignoreBOM", () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x41, 0x00]);
    expect(new TextDecoder("utf-16le").decode(bytes)).toBe("A");
    expect(new TextDecoder("utf-16le", { ignoreBOM: true }).decode(bytes)).toBe("\ufeffA");
    expect(new TextDecoder("utf-16be").decode(new Uint8Array([0xfe, 0xff, 0x00, 0x42]))).toBe("B");
    // A BOM of the other byte order is just a character.
    expect(new TextDecoder("utf-16be").decode(new Uint8Array([0xff, 0xfe]))).toBe("\ufffe");
  });

  test("the BOM is handled again after each flush", () => {
    const decoder = new TextDecoder("utf-16le");
    expect(decoder.decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toBe("A");
    expect(decoder.decode(new Uint8Array([0xff, 0xfe, 0x42, 0x00]))).toBe("B");
  });

  test("x-user-defined maps high bytes to the private use area", () => {
    expect(new TextDecoder("x-user-defined").decode(new Uint8Array([0x41, 0x80, 0xff]))).toBe(
      "A\uf780\uf7ff",
    );
  });

  test("the replacement encoding and unknown labels throw a RangeError", () => {
    expect(() => new TextDecoder("iso-2022-kr")).toThrow(RangeError);
    expect(() => new TextDecoder("no-such-encoding")).toThrow(RangeError);
  });
});
