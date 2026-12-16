import { describe, expect, test } from "vitest";

import { URLSearchParams } from "../../src/wintertc/url-search-params.js";

/**
 * Collect the pairs of a URLSearchParams through forEach.
 *
 * @param params - The parameters.
 * @returns `[name, value]` pairs.
 */
function pairs(params: URLSearchParams): string[][] {
  const out: string[][] = [];
  params.forEach((value, name) => out.push([name, value]));
  return out;
}

describe("URLSearchParams", () => {
  test("parses a query string, ignoring a leading ?", () => {
    const params = new URLSearchParams("?a=1&b=2&&a=3&c");
    expect(pairs(params)).toEqual([
      ["a", "1"],
      ["b", "2"],
      ["a", "3"],
      ["c", ""],
    ]);
    expect(params.size).toBe(4);
  });

  test("decodes plus signs and percent escapes as UTF-8", () => {
    const params = new URLSearchParams("q=a+b%20c&e=%E2%82%AC&bad=%zz%4&inv=%FF");
    expect(params.get("q")).toBe("a b c");
    expect(params.get("e")).toBe("€");
    expect(params.get("bad")).toBe("%zz%4");
    expect(params.get("inv")).toBe("�");
  });

  test("accepts pairs and records", () => {
    expect(
      pairs(
        new URLSearchParams([
          ["x", "1"],
          ["y", "2"],
        ]),
      ),
    ).toEqual([
      ["x", "1"],
      ["y", "2"],
    ]);
    expect(pairs(new URLSearchParams({ x: "1", y: "2" }))).toEqual([
      ["x", "1"],
      ["y", "2"],
    ]);
    expect(() => new URLSearchParams([["x"]])).toThrow(TypeError);
  });

  test("copies another URLSearchParams", () => {
    const source = new URLSearchParams("a=1");
    const copy = new URLSearchParams(source);
    source.append("b", "2");
    expect(copy.toString()).toBe("a=1");
  });

  test("accepts any iterable of pairs", () => {
    const pairsIterable = new Map([
      ["x", "1"],
      ["y", "2"],
    ]);
    expect(new URLSearchParams(pairsIterable).toString()).toBe("x=1&y=2");

    /**
     * Yield pairs that are themselves iterables (sets of two values).
     *
     * @yields Two-value iterables.
     */
    function* generated(): Generator<Iterable<string>> {
      yield new Set(["a", "b"]);
    }
    expect(new URLSearchParams(generated()).toString()).toBe("a=b");
    expect(() => new URLSearchParams([["x", "1", "2"]])).toThrow(TypeError);
    expect(() => new URLSearchParams(["ab"] as unknown as string[][])).toThrow(TypeError);
  });

  test("converts records as WebIDL does", () => {
    const record = Object.create({ inherited: "no" }) as Record<string, string>;
    record["b"] = "1";
    record["a"] = "2";
    Object.defineProperty(record, "hidden", { value: "no", enumerable: false });
    expect(new URLSearchParams(record).toString()).toBe("b=1&a=2");

    // Keys equal after USVString conversion keep the first position and the last value.
    expect(pairs(new URLSearchParams({ "\ud835x": "1", xx: "2", "\ud83dx": "3" }))).toEqual([
      ["\ufffdx", "3"],
      ["xx", "2"],
    ]);
    const symbolKeyed = { [Symbol("s")]: "x" } as unknown as Record<string, string>;
    expect(() => new URLSearchParams(symbolKeyed)).toThrow(TypeError);
  });

  test("converts other values to strings", () => {
    expect(new URLSearchParams(123 as unknown as string).toString()).toBe("123=");
    expect(new URLSearchParams(undefined).toString()).toBe("");
    expect(() => new URLSearchParams(Symbol("s") as unknown as string)).toThrow(TypeError);
    const params = new URLSearchParams();
    params.append(1 as unknown as string, null as unknown as string);
    expect(params.toString()).toBe("1=null");
  });

  test("iterates with keys, values, entries and for-of over the live list", () => {
    const params = new URLSearchParams("a=1&b=2&c=3");
    expect([...params.keys()]).toEqual(["a", "b", "c"]);
    expect([...params.values()]).toEqual(["1", "2", "3"]);
    expect([...params.entries()]).toEqual([
      ["a", "1"],
      ["b", "2"],
      ["c", "3"],
    ]);

    const seen: string[] = [];
    for (const [name] of params) {
      seen.push(name);
      if (name === "a") {
        params.delete("b");
      }
    }
    expect(seen).toEqual(["a", "c"]);
  });

  test("forEach passes thisArg and rejects non-callables", () => {
    const params = new URLSearchParams("a=1");
    const context = { calls: 0 };
    params.forEach(function (this: typeof context) {
      this.calls++;
    }, context);
    expect(context.calls).toBe(1);
    expect(() => params.forEach(null as unknown as () => void)).toThrow(TypeError);
  });

  test("has a class string and WebIDL function lengths", () => {
    expect(Object.prototype.toString.call(new URLSearchParams())).toBe("[object URLSearchParams]");
    expect(URLSearchParams.length).toBe(0);
    expect(URLSearchParams.prototype.delete.length).toBe(1);
    expect(URLSearchParams.prototype.has.length).toBe(1);
    expect(URLSearchParams.prototype.forEach.length).toBe(1);
  });

  test("serializes with the form-urlencoded set", () => {
    const params = new URLSearchParams();
    params.append("a b", "c&d=e");
    params.append("sym", "*-._~!'()");
    params.append("é", "\ud800");
    expect(params.toString()).toBe("a+b=c%26d%3De&sym=*-._%7E%21%27%28%29&%C3%A9=%EF%BF%BD");
  });

  test("get, getAll, has, delete with values, set", () => {
    const params = new URLSearchParams("a=1&b=2&a=3");
    expect(params.getAll("a")).toEqual(["1", "3"]);
    expect(params.has("a", "3")).toBe(true);
    expect(params.has("a", "4")).toBe(false);
    params.delete("a", "1");
    expect(params.toString()).toBe("b=2&a=3");
    params.set("b", "9");
    params.set("z", "0");
    expect(params.toString()).toBe("b=9&a=3&z=0");
    params.delete("b");
    expect(params.get("b")).toBeNull();
  });

  test("sort is stable and compares code units", () => {
    const params = new URLSearchParams("z=1&a=2&�=3&a=1&🌈=4");
    params.sort();
    expect(pairs(params)).toEqual([
      ["a", "2"],
      ["a", "1"],
      ["z", "1"],
      ["🌈", "4"],
      ["�", "3"],
    ]);
  });
});
