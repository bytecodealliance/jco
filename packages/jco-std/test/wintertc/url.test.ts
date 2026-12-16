// Needs the components built: `node scripts/build-wintertc-components.mjs`.
import { describe, expect, test } from "vitest";

import { parseUrl } from "../../src/wintertc/internal/url-hook.js";
import { URL } from "../../src/wintertc/url.js";

describe("URL", () => {
  test("parses and exposes every component", () => {
    const url = new URL("HTTPS://user:pa ss@EXAMPLE.com:443/a/./b/../c?x=1&y=2#frag");
    expect(url.href).toBe("https://user:pa%20ss@example.com/a/c?x=1&y=2#frag");
    expect(url.origin).toBe("https://example.com");
    expect(url.protocol).toBe("https:");
    expect(url.username).toBe("user");
    expect(url.password).toBe("pa%20ss");
    expect(url.host).toBe("example.com");
    expect(url.hostname).toBe("example.com");
    expect(url.port).toBe("");
    expect(url.pathname).toBe("/a/c");
    expect(url.search).toBe("?x=1&y=2");
    expect(url.hash).toBe("#frag");
    expect(url.toString()).toBe(url.href);
    expect(url.toJSON()).toBe(url.href);
    expect(JSON.stringify({ url })).toBe(`{"url":"${url.href}"}`);
  });

  test("resolves against a base string or URL", () => {
    expect(new URL("../d?q", "http://h/a/b/c").href).toBe("http://h/a/d?q");
    expect(new URL("/x", new URL("http://h/a")).href).toBe("http://h/x");
  });

  test("handles IDNA and IPv6 hosts", () => {
    expect(new URL("http://münchen.de/").host).toBe("xn--mnchen-3ya.de");
    expect(new URL("http://[0:0::1]:8080/").host).toBe("[::1]:8080");
    expect(new URL("http://0x7f.1/").hostname).toBe("127.0.0.1");
  });

  test("throws a TypeError for invalid URLs", () => {
    expect(() => new URL("not a url")).toThrow(TypeError);
    expect(() => new URL("/x", "also not")).toThrow(TypeError);
    expect(() => new URL("http://exa mple.com/")).toThrow(TypeError);
  });

  test("URL.parse and URL.canParse", () => {
    expect(URL.parse("nope")).toBeNull();
    expect(URL.parse("/p", "https://e.com")?.href).toBe("https://e.com/p");
    expect(URL.canParse("https://e.com")).toBe(true);
    expect(URL.canParse("/p")).toBe(false);
    expect(URL.canParse("/p", "https://e.com")).toBe(true);
  });

  test("setters update the URL and ignore invalid values", () => {
    const url = new URL("http://example.com/path");
    url.protocol = "https";
    url.username = "me";
    url.password = "secret";
    url.port = "8443";
    url.pathname = "a b";
    url.hash = "top";
    expect(url.href).toBe("https://me:secret@example.com:8443/a%20b#top");

    url.port = "not a port";
    expect(url.port).toBe("8443");
    url.protocol = "1nvalid";
    expect(url.protocol).toBe("https:");
    url.host = "other.org:80";
    expect(url.host).toBe("other.org:80");
    url.hostname = "third.net";
    expect(url.href).toBe("https://me:secret@third.net:80/a%20b#top");
  });

  test("the href setter throws on invalid URLs", () => {
    const url = new URL("http://a/");
    expect(() => {
      url.href = "::";
    }).toThrow(TypeError);
    expect(url.href).toBe("http://a/");
    url.href = "https://b/?k=v";
    expect(url.searchParams.get("k")).toBe("v");
  });

  test("searchParams stays in sync with the query", () => {
    const url = new URL("http://h/?a=1&b=2");
    const params = url.searchParams;
    expect(url.searchParams).toBe(params);
    expect(params.get("a")).toBe("1");

    params.append("c", "x y");
    expect(url.search).toBe("?a=1&b=2&c=x+y");
    params.delete("a");
    expect(url.href).toBe("http://h/?b=2&c=x+y");

    url.search = "?z=9";
    expect(params.get("z")).toBe("9");
    expect(params.has("b")).toBe(false);

    params.delete("z");
    expect(url.search).toBe("");
    expect(url.href).toBe("http://h/");
  });

  test("emptying searchParams removes the query of an opaque-path URL", () => {
    const url = new URL("data:text?query");
    url.searchParams.delete("query");
    expect(url.href).toBe("data:text");
  });

  test("lone surrogates become U+FFFD", () => {
    expect(new URL("http://h/\ud800").pathname).toBe("/%EF%BF%BD");
  });

  test("converts arguments to strings as WebIDL does", () => {
    const stringifiable = { toString: (): string => "http://h/obj" } as unknown as string;
    expect(new URL(stringifiable).href).toBe("http://h/obj");
    expect(new URL(undefined as unknown as string, "http://h/a/").href).toBe(
      "http://h/a/undefined",
    );
    expect(URL.canParse(null as unknown as string, "http://h/")).toBe(true);
    expect(() => new URL(Symbol("s") as unknown as string)).toThrow(TypeError);
    expect(() => URL.canParse("http://h/", Symbol("s") as unknown as string)).toThrow(TypeError);

    const url = new URL("http://h/");
    url.pathname = 42 as unknown as string;
    expect(url.pathname).toBe("/42");
    expect(() => {
      url.hash = Symbol("s") as unknown as string;
    }).toThrow(TypeError);
  });

  test("has a class string and WebIDL function lengths", () => {
    expect(Object.prototype.toString.call(new URL("http://h/"))).toBe("[object URL]");
    expect(URL.length).toBe(1);
    expect(URL.parse.length).toBe(1);
    expect(URL.canParse.length).toBe(1);
  });
});

describe("parseUrl (fetch hook)", () => {
  test("returns the parts fetch needs", () => {
    const parsed = parseUrl("HTTP://u:p@Example.com:80/x#h", null);
    expect(parsed?.href).toBe("http://u:p@example.com/x#h");
    expect(parsed?.protocol).toBe("http:");
    expect(parsed?.username).toBe("u");
    expect(parsed?.password).toBe("p");
    expect(parsed?.host).toBe("example.com");
    expect(parsed?.hash).toBe("#h");
    expect(parseUrl("x", null)).toBeNull();
    expect(parseUrl("x", "https://e.com/a/")?.href).toBe("https://e.com/a/x");
  });
});
