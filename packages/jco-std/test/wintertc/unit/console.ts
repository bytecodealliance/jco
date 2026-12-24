import { describe, expect, test } from "vitest";

import { console, flushOutput } from "../../../src/wintertc/console.js";
import { describeError, inspect } from "../../../src/wintertc/internal/console-output.js";
import { performance, Performance } from "../../../src/wintertc/performance.js";

/** Values whose accessors or traps throw when inspected. */
function hostileValues(): unknown[] {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const error = new Error("hostile");
  Object.defineProperty(error, "stack", {
    get(): string {
      throw new Error("stack");
    },
  });
  class Unnamed {
    static get name(): string {
      throw new Error("name");
    }
  }
  return [revoked.proxy, error, Unnamed];
}

describe("console formatting", () => {
  test("primitives, containers and cycles", () => {
    const format = (value: unknown): string => inspect(value, 2, false);
    expect(format("it's\n")).toBe("'it\\'s\\n'");
    expect(format(-0)).toBe("-0");
    expect(format(5n)).toBe("5n");
    expect(format([1, , "a"])).toBe("[ 1, <1 empty item>, 'a' ]");
    expect(format(new Uint8Array([1, 2]))).toBe("Uint8Array(2) [ 1, 2 ]");
    expect(format(new Map([["k", { v: 1 }]]))).toBe("Map(1) { 'k' => { v: 1 } }");
    expect(format(new Set([1]))).toBe("Set(1) { 1 }");
    expect(format({ a: { b: { c: { d: 1 } } } })).toBe("{ a: { b: { c: [Object] } } }");
    const cycle: { self?: object } = {};
    cycle.self = cycle;
    expect(format(cycle)).toBe("{ self: [Circular] }");
  });

  test("getters are shown, not called", () => {
    const value = {
      get now(): number {
        throw new Error("called");
      },
    };
    expect(inspect(value, 2, false)).toBe("{ now: [Getter] }");
  });

  test("at most 100 items are shown", () => {
    const items = Array.from({ length: 102 }, () => 0);
    for (const value of [items, new Uint8Array(102), new Set(items.map((_, i) => i))]) {
      expect(inspect(value, 2, false)).toContain("... 2 more items");
    }
    expect(inspect(new Map(items.map((_, i) => [i, i])), 2, false)).toContain("... 2 more items");
    expect(inspect(new Set(items.slice(2).map((_, i) => i)), 2, false)).not.toContain("more items");
  });

  test("errors show their causes, up to a limit", () => {
    const text = describeError(new Error("outer", { cause: new Error("inner", { cause: "why" }) }));
    expect(text).toContain("Error: outer");
    expect(text).toContain("[cause]: Error: inner");
    expect(text).toContain("[cause]: why");
    expect(describeError(new Error("plain"))).not.toContain("[cause]");
    const loop = new Error("loop");
    loop.cause = loop;
    expect(describeError(loop)).toContain("[cause]: Error: loop");
  });

  test("values whose accessors or traps throw can be logged", () => {
    for (const value of hostileValues()) {
      expect(() => console.log(value)).not.toThrow();
      expect(() => console.log("%s %o", value, value)).not.toThrow();
      expect(() => console.log({ value })).not.toThrow();
    }
  });
});

describe("flushOutput", () => {
  test("resolves with and without pending output", async () => {
    await flushOutput();
    console.log("pending");
    console.error("pending");
    await flushOutput();
    await flushOutput();
  });
});

describe("performance", () => {
  test("now() advances from the time origin", () => {
    const first = performance.now();
    const second = performance.now();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(first);
    expect(performance.timeOrigin).toBe(performance.timeOrigin);
    expect(performance.toJSON()).toEqual({ timeOrigin: performance.timeOrigin });
  });

  test("Performance can't be constructed", () => {
    const construct = Performance as unknown as new () => Performance;
    expect(() => new construct()).toThrow(TypeError);
  });
});
