// Runs inside a componentize-qjs component composed with the `jco:wintertc/encoding` Rust
// component; see `../component/driver.ts`.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { atob, btoa } from "../../../src/wintertc/base64.js";
import { TextDecoder, TextEncoder } from "../../../src/wintertc/encoding.js";

describe("base64", () => {
  test("btoa and atob round-trip Latin-1", () => {
    expect(btoa("hello")).toBe("aGVsbG8=");
    expect(atob("aGVsbG8=")).toBe("hello");
    expect(atob(btoa("ÿ\u0000"))).toBe("ÿ\u0000");
  });

  test("btoa rejects code points above U+00FF", () => {
    expect(() => btoa("€")).toThrow(expect.objectContaining({ name: "InvalidCharacterError" }));
  });

  test.each([
    ["", ""],
    ["f", "Zg=="],
    ["fo", "Zm8="],
    ["foo", "Zm9v"],
  ])("btoa(%j) is %j", (input, encoded) => {
    expect(btoa(input)).toBe(encoded);
  });
});

describe("TextEncoder and TextDecoder", () => {
  let encoder: TextEncoder;

  beforeAll(() => {
    encoder = new TextEncoder();
  });

  test("encode to UTF-8", () => {
    expect(encoder.encode("h€")).toEqual(new Uint8Array([104, 226, 130, 172]));
    expect(Array.from(encoder.encode("\ud800"))).toEqual([0xef, 0xbf, 0xbd]);
  });

  test("decode with fatal rejects invalid bytes", () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    expect(decoder.decode(new Uint8Array([0xe2, 0x82, 0xac]))).toBe("€");
    expect(() => decoder.decode(new Uint8Array([0xff]))).toThrow(TypeError);
  });
});

describe("TextDecoder composed with the encoding component", () => {
  const seen: string[] = [];

  beforeEach(() => {
    seen.push("before");
  });

  afterEach(() => {
    seen.push("after");
  });

  test("decodes a legacy encoding", () => {
    expect(new TextDecoder("windows-1252").decode(new Uint8Array([0x80, 0x41]))).toBe("€A");
    expect(new TextDecoder("latin1")).toMatchObject({ encoding: "windows-1252" });
  });

  test("throws a RangeError for unknown labels", () => {
    expect(() => new TextDecoder("not-an-encoding")).toThrow(RangeError);
  });

  test("hooks ran around each test", () => {
    expect(seen).toEqual(["before", "after", "before", "after", "before"]);
  });

  test("awaits async tests", async () => {
    const value = await new Promise<string>((resolve) => {
      queueMicrotask(() => resolve("later"));
    });
    await expect(Promise.resolve(value)).resolves.toBe("later");
    await expect(Promise.reject(new TypeError("no"))).rejects.toThrow("no");
  });
});
