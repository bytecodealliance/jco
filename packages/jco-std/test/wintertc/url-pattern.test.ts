// Needs the components built: `node scripts/build-wintertc-components.mjs`.
import { describe, expect, test } from "vitest";

import { URLPattern } from "../../src/wintertc/url-pattern.js";
import type { URLPatternOptions } from "../../src/wintertc/url-pattern.js";

describe("URLPattern", () => {
  test("compiles an init dictionary and exposes component patterns", () => {
    const pattern = new URLPattern({ pathname: "/books/:id" });
    expect(pattern.protocol).toBe("*");
    expect(pattern.hostname).toBe("*");
    expect(pattern.pathname).toBe("/books/:id");
    expect(pattern.hasRegExpGroups).toBe(false);
  });

  test("exec returns inputs and named groups", () => {
    const pattern = new URLPattern({ pathname: "/books/:id" });
    const result = pattern.exec("https://example.com/books/123?x");
    expect(result).not.toBeNull();
    expect(result?.inputs).toEqual(["https://example.com/books/123?x"]);
    expect(result?.pathname).toEqual({ input: "/books/123", groups: { id: "123" } });
    expect(result?.hostname.groups).toEqual({ "0": "example.com" });
    expect(result?.search.input).toBe("x");
    expect(pattern.exec("https://example.com/authors/1")).toBeNull();
  });

  test("pattern strings with a base URL", () => {
    const pattern = new URLPattern("/api/:version/*", "https://example.com");
    expect(pattern.protocol).toBe("https");
    expect(pattern.hostname).toBe("example.com");
    expect(pattern.test("https://example.com/api/v1/users")).toBe(true);
    expect(pattern.test("/api/v2/x", "https://example.com")).toBe(true);
    expect(pattern.test("https://other.com/api/v1/users")).toBe(false);
    expect(pattern.exec("/api/v2/x", "https://example.com")?.inputs).toEqual([
      "/api/v2/x",
      "https://example.com",
    ]);
  });

  test("optional groups that don't match are undefined", () => {
    const pattern = new URLPattern({ pathname: "/a/:b?" });
    const result = pattern.exec({ pathname: "/a" });
    expect(result?.pathname.groups).toEqual({ b: undefined });
  });

  test("regular expression groups", () => {
    const pattern = new URLPattern({ pathname: "/post/:id(\\d+)" });
    expect(pattern.hasRegExpGroups).toBe(true);
    expect(pattern.test({ pathname: "/post/42" })).toBe(true);
    expect(pattern.test({ pathname: "/post/abc" })).toBe(false);
  });

  test("ignoreCase, with and without a base URL", () => {
    expect(
      new URLPattern({ pathname: "/Foo" }, { ignoreCase: true }).test({ pathname: "/fOO" }),
    ).toBe(true);
    expect(new URLPattern({ pathname: "/Foo" }).test({ pathname: "/fOO" })).toBe(false);
    expect(
      new URLPattern("/Foo", "https://e.com", { ignoreCase: true }).test("https://e.com/foo"),
    ).toBe(true);
  });

  test("no input matches everything", () => {
    const pattern = new URLPattern();
    expect(pattern.test("https://anything.example/at/all")).toBe(true);
    expect(pattern.test()).toBe(true);
  });

  test("invalid input throws or doesn't match", () => {
    expect(() => new URLPattern("/relative")).toThrow(TypeError);
    expect(() => new URLPattern({ pathname: "/(" })).toThrow(TypeError);
    expect(() => new URLPattern({ pathname: "/x" }, "https://e.com")).toThrow(TypeError);
    const pattern = new URLPattern({ pathname: "/x" });
    expect(() => pattern.test({ pathname: "/x" }, "https://e.com")).toThrow(TypeError);
    expect(pattern.test("not a url")).toBe(false);
  });

  test("converts dictionary members and the base URL to strings", () => {
    const pattern = new URLPattern({ port: 8080 as unknown as string, pathname: "/a" });
    expect(pattern.port).toBe("8080");
    expect(pattern.test({ port: 8080 as unknown as string, pathname: "/a" })).toBe(true);
    expect(() => new URLPattern({ pathname: Symbol("s") as unknown as string })).toThrow(TypeError);

    const base = { toString: (): string => "https://e.com" } as unknown as URLPatternOptions;
    // An object in second position is the options dictionary; a non-object is the base URL.
    expect(() => new URLPattern("/x", base)).toThrow(TypeError);
    expect(new URLPattern("/x", base as unknown as string, {}).hostname).toBe("e.com");
  });

  test("exec reports the converted dictionary as its input", () => {
    const pattern = new URLPattern({ pathname: "/a" });
    const input = { pathname: "/a", extra: "ignored", search: undefined };
    const result = pattern.exec(input);
    expect(result?.inputs).toEqual([{ pathname: "/a" }]);
    expect(result?.inputs[0]).not.toBe(input);
  });

  test("ignoreCase is converted to a boolean", () => {
    const options = { ignoreCase: 1 } as unknown as URLPatternOptions;
    expect(new URLPattern({ pathname: "/Foo" }, options).test({ pathname: "/foo" })).toBe(true);
    expect(
      new URLPattern({ pathname: "/Foo" }, null as unknown as URLPatternOptions).test({
        pathname: "/Foo",
      }),
    ).toBe(true);
  });

  test("has a class string", () => {
    expect(Object.prototype.toString.call(new URLPattern())).toBe("[object URLPattern]");
  });

  test("regex groups use Rust regex semantics: lookahead is rejected", () => {
    expect(() => new URLPattern({ pathname: "/(?=a)a" })).toThrow(TypeError);
  });
});
