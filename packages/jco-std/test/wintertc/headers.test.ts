import { describe, expect, test } from "vitest";

import { Headers, setHeadersGuard } from "../../src/wintertc/headers.js";

/**
 * Collect the sorted and combined view through forEach.
 *
 * @param headers - The headers.
 * @returns `[name, value]` pairs.
 */
function pairs(headers: Headers): string[][] {
  const out: string[][] = [];
  headers.forEach((value, name) => out.push([name, value]));
  return out;
}

describe("Headers", () => {
  test("is case-insensitive and combines values", () => {
    const headers = new Headers({ "Content-Type": "text/plain" });
    headers.append("X-A", "1");
    headers.append("x-a", "2");
    expect(headers.get("content-type")).toBe("text/plain");
    expect(headers.get("X-A")).toBe("1, 2");
    expect(headers.has("x-A")).toBe(true);
    expect(headers.get("missing")).toBeNull();
  });

  test("normalizes and validates values and names", () => {
    const headers = new Headers();
    headers.set("a", " \t value \r\n");
    expect(headers.get("a")).toBe("value");
    expect(() => headers.set("bad name", "x")).toThrow(TypeError);
    expect(() => headers.set("", "x")).toThrow(TypeError);
    expect(() => headers.set("a", "x\ny")).toThrow(TypeError);
    expect(() => headers.set("a", "x\0y")).toThrow(TypeError);
    expect(() => headers.set("a", "Ā")).toThrow(TypeError);
    expect(() => new Headers([["a"]])).toThrow(TypeError);
  });

  test("forEach sorts, combines, and keeps set-cookie separate", () => {
    const headers = new Headers([
      ["b", "1"],
      ["Set-Cookie", "x=1"],
      ["A", "2"],
      ["b", "3"],
      ["set-cookie", "y=2"],
    ]);
    expect(pairs(headers)).toEqual([
      ["a", "2"],
      ["b", "1, 3"],
      ["set-cookie", "x=1"],
      ["set-cookie", "y=2"],
    ]);
    expect(headers.getSetCookie()).toEqual(["x=1", "y=2"]);
    expect(headers.get("set-cookie")).toBe("x=1, y=2");
  });

  test("forEach reflects changes made during the walk", () => {
    const headers = new Headers({ a: "1", c: "3" });
    const seen: string[] = [];
    headers.forEach((_value, name) => {
      seen.push(name);
      if (name === "a") {
        headers.set("b", "2");
      }
    });
    expect(seen).toEqual(["a", "b", "c"]);
  });

  test("set replaces all values and keeps first casing", () => {
    const headers = new Headers([
      ["X-Y", "1"],
      ["x-y", "2"],
    ]);
    headers.set("x-Y", "3");
    expect(headers.get("x-y")).toBe("3");
    headers.delete("X-y");
    expect(headers.has("x-y")).toBe(false);
  });

  test("copies another Headers", () => {
    const source = new Headers({ a: "1" });
    const copy = new Headers(source);
    source.set("a", "2");
    expect(copy.get("a")).toBe("1");
  });

  test("accepts any iterable of iterable pairs", () => {
    const pairsMap = new Map([
      ["a", "1"],
      ["b", "2"],
    ]);
    expect([...new Headers(pairsMap)]).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);

    /**
     * Yield pairs as sets of two values, to check inner iterables too.
     *
     * @returns The pairs.
     */
    function* generated(): Generator<Iterable<string>> {
      yield new Set(["x", "1"]);
    }
    expect(new Headers(generated()).get("x")).toBe("1");
    expect(() => new Headers(["ab"] as unknown as string[][])).toThrow(TypeError);
    expect(() => new Headers({ [Symbol.iterator]: 1 } as unknown as string[][])).toThrow(TypeError);
    expect(() => new Headers(null as unknown as string[][])).toThrow(TypeError);
  });

  test("converts records by own enumerable keys", () => {
    const proto = { inherited: "x" };
    const record = Object.create(proto, {
      a: { value: "1", enumerable: true },
      hidden: { value: "2", enumerable: false },
    }) as Record<string, string>;
    const headers = new Headers(record);
    expect([...headers.keys()]).toEqual(["a"]);
    expect(() => new Headers({ [Symbol("s")]: "x" } as unknown as Record<string, string>)).toThrow(
      TypeError,
    );
  });

  test("keys, values, entries and Symbol.iterator use the sorted and combined view", () => {
    const headers = new Headers([
      ["B", "1"],
      ["set-cookie", "x"],
      ["a", "2"],
      ["b", "3"],
      ["Set-Cookie", "y"],
    ]);
    expect([...headers.keys()]).toEqual(["a", "b", "set-cookie", "set-cookie"]);
    expect([...headers.values()]).toEqual(["2", "1, 3", "x", "y"]);
    expect([...headers.entries()]).toEqual([
      ["a", "2"],
      ["b", "1, 3"],
      ["set-cookie", "x"],
      ["set-cookie", "y"],
    ]);
    expect([...headers]).toEqual([...headers.entries()]);
  });

  test("iterators reflect changes made during iteration", () => {
    const headers = new Headers({ a: "1", c: "3" });
    const seen: string[] = [];
    for (const [name] of headers) {
      seen.push(name);
      if (name === "a") {
        headers.set("b", "2");
      }
    }
    expect(seen).toEqual(["a", "b", "c"]);
  });

  test("forEach passes thisArg and checks the callback", () => {
    const headers = new Headers({ a: "1" });
    const context = { calls: 0 };
    headers.forEach(function (this: { calls: number }) {
      this.calls++;
    }, context);
    expect(context.calls).toBe(1);
    expect(() => new Headers().forEach(null as unknown as () => void)).toThrow(TypeError);
  });

  test("has a toStringTag", () => {
    expect(Object.prototype.toString.call(new Headers())).toBe("[object Headers]");
  });

  test("immutable guard rejects changes", () => {
    const headers = new Headers({ a: "1" });
    setHeadersGuard(headers, "immutable");
    expect(() => headers.set("a", "2")).toThrow(TypeError);
    expect(() => headers.append("a", "2")).toThrow(TypeError);
    expect(() => headers.delete("a")).toThrow(TypeError);
    expect(headers.get("a")).toBe("1");
  });

  test("does not filter forbidden header names", () => {
    const headers = new Headers({ "Set-Cookie": "a=1", Host: "example.com" });
    setHeadersGuard(headers, "response");
    headers.append("set-cookie", "b=2");
    expect(headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(headers.get("host")).toBe("example.com");
  });
});
