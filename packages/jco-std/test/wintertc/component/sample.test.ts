// Runs inside a componentize-qjs component composed with the `jco:wintertc/url` and
// `jco:wintertc/encoding` Rust components; see `driver.ts`.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { atob, btoa } from "../../../src/wintertc/base64.js";
import { TextDecoder, TextEncoder } from "../../../src/wintertc/encoding.js";
import { URL } from "../../../src/wintertc/url.js";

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

describe("URL composed with the url component", () => {
  const seen: string[] = [];

  beforeEach(() => {
    seen.push("before");
  });

  afterEach(() => {
    seen.push("after");
  });

  test("parses and serializes", () => {
    const url = new URL("HTTPS://EXAMPLE.com:443/a/./b/../c?x=1#frag");
    expect(url.href).toBe("https://example.com/a/c?x=1#frag");
    expect(url).toMatchObject({ protocol: "https:", hostname: "example.com", hash: "#frag" });
  });

  test("handles IDNA hosts and resolves relative URLs", () => {
    expect(new URL("http://münchen.de/").host).toBe("xn--mnchen-3ya.de");
    expect(new URL("../d?q", "http://h/a/b/c").href).toBe("http://h/a/d?q");
  });

  test("throws a TypeError for invalid URLs", () => {
    expect(() => new URL("not a url")).toThrow(TypeError);
    expect(URL.canParse("not a url")).toBe(false);
  });

  test("hooks ran around each test", () => {
    expect(seen).toEqual(["before", "after", "before", "after", "before", "after", "before"]);
  });

  test("awaits async tests", async () => {
    const value = await new Promise<string>((resolve) => {
      queueMicrotask(() => resolve("later"));
    });
    await expect(Promise.resolve(value)).resolves.toBe("later");
    await expect(Promise.reject(new TypeError("no"))).rejects.toThrow("no");
  });
});
