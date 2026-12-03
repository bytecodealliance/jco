import { describe, expect, test } from "vitest";

import { atob, btoa } from "../../src/wintertc/base64.js";
import { DOMException } from "../../src/wintertc/dom-exception.js";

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

  test("round trips every byte", () => {
    let all = "";
    for (let i = 0; i < 256; i++) {
      all += String.fromCodePoint(i);
    }
    expect(atob(btoa(all))).toBe(all);
  });
});
