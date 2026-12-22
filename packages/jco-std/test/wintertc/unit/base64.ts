import { describe, expect, test } from "vitest";

import { atob, btoa } from "../../../src/wintertc/base64.js";
import { DOMException } from "../../../src/wintertc/dom-exception.js";
import {
  base64DecodeFallback,
  base64EncodeFallback,
} from "../../../src/wintertc/internal/base64.js";

describe("btoa", () => {
  test("encodes binary strings with padding", () => {
    expect(btoa("")).toBe("");
    expect(btoa("f")).toBe("Zg==");
    expect(btoa("fo")).toBe("Zm8=");
    expect(btoa("foo")).toBe("Zm9v");
    expect(btoa("ÿ\u0000")).toBe("/wA=");
  });

  test("rejects code units above 0xFF", () => {
    let error: Error | null = null;
    try {
      btoa("€");
    } catch (e) {
      error = e as Error;
    }
    expect(error).toBeInstanceOf(DOMException);
    expect(error?.name).toBe("InvalidCharacterError");
  });
});

describe("atob", () => {
  test("forgiving-base64 decode", () => {
    expect(atob("Zm9v")).toBe("foo");
    expect(atob("Zg")).toBe("f");
    expect(atob(" Z m 8 = \n")).toBe("fo");
    expect(atob("/wA=")).toBe("ÿ\u0000");
    expect(atob("")).toBe("");
  });

  test("rejects malformed input", () => {
    for (const input of ["Z", "Zg=", "Zm9v=", "Z===", "Zm9v!", "Zg==Zg=="]) {
      expect(() => atob(input), input).toThrow(DOMException);
    }
  });

  test("converts arguments to strings as WebIDL does", () => {
    expect(btoa(12 as unknown as string)).toBe("MTI=");
    expect(atob(null as unknown as string)).toBe("\x9e\xe9e");
    expect(() => btoa(Symbol("s") as unknown as string)).toThrow(TypeError);
  });

  test("requires an argument", () => {
    expect(() => (atob as () => string)()).toThrow(TypeError);
    expect(() => (btoa as () => string)()).toThrow(TypeError);
    expect(atob.length).toBe(1);
    expect(btoa.length).toBe(1);
  });

  test("round trips every byte", () => {
    let all = "";
    for (let i = 0; i < 256; i++) {
      all += String.fromCodePoint(i);
    }
    expect(atob(btoa(all))).toBe(all);
  });
});

// QuickJS has `Uint8Array.fromBase64` and `toBase64`, so `atob` and `btoa` don't reach these there.
describe("base64 without engine support", () => {
  test("encodes with padding", () => {
    const bytes = new Uint8Array([0xff, 0x00, 0x66, 0x6f]);
    expect(base64EncodeFallback(bytes.subarray(0, 0))).toBe("");
    expect(base64EncodeFallback(bytes.subarray(0, 1))).toBe("/w==");
    expect(base64EncodeFallback(bytes.subarray(0, 2))).toBe("/wA=");
    expect(base64EncodeFallback(bytes.subarray(0, 3))).toBe("/wBm");
    expect(base64EncodeFallback(bytes)).toBe("/wBmbw==");
  });

  test("decodes forgivingly", () => {
    const foo = [0x66, 0x6f, 0x6f];
    expect(Array.from(base64DecodeFallback("Zm9v") ?? [])).toEqual(foo);
    expect(Array.from(base64DecodeFallback(" Z\tm\n9\f\rv ") ?? [])).toEqual(foo);
    expect(Array.from(base64DecodeFallback("Zm8") ?? [])).toEqual(foo.slice(0, 2));
    expect(Array.from(base64DecodeFallback("Zh==") ?? [])).toEqual(foo.slice(0, 1));
    expect(base64DecodeFallback("")?.length).toBe(0);
    for (const input of ["Z", "Zg=", "Zm9v=", "Z===", "Zm9v!", "Zg==Zg==", "-_-_", "Zm9v\v"]) {
      expect(base64DecodeFallback(input), input).toBe(null);
    }
  });

  test("round trips every byte", () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const decoded = base64DecodeFallback(base64EncodeFallback(all));
    expect(Array.from(decoded ?? [])).toEqual(Array.from(all));
  });
});
