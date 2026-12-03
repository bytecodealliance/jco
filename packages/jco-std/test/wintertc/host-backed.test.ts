import { describe, expect, test } from "vitest";

import { console } from "../../src/wintertc/console.js";
import { Crypto, crypto } from "../../src/wintertc/crypto.js";
import { DOMException, QuotaExceededError } from "../../src/wintertc/dom-exception.js";
import { Event, EventTarget } from "../../src/wintertc/events.js";
import { Navigator, navigator } from "../../src/wintertc/navigator.js";
import { Performance, performance } from "../../src/wintertc/performance.js";
import { captureOutput } from "./component/peer-client.js";

// The console tests check what reaches the component's real stdout and stderr: `captureOutput`
// reads it back from the driver's Node peer.

describe("performance", () => {
  test("now() is monotonic and timeOrigin is a wall-clock time", () => {
    const a = performance.now();
    const b = performance.now();
    expect(b).toBeGreaterThanOrEqual(a);
    expect(Math.abs(performance.timeOrigin + b - Date.now())).toBeLessThan(1000);
    expect(performance.toJSON()).toEqual({ timeOrigin: performance.timeOrigin });
  });

  test("is the only Performance, an EventTarget", () => {
    expect(performance).toBeInstanceOf(Performance);
    expect(performance).toBeInstanceOf(EventTarget);
    expect(() => new Performance()).toThrow(TypeError);
    expect(Object.prototype.toString.call(performance)).toBe("[object Performance]");
    let handled = false;
    performance.addEventListener("test", () => {
      handled = true;
    });
    performance.dispatchEvent(new Event("test"));
    expect(handled).toBe(true);
  });
});

describe("crypto", () => {
  test("getRandomValues fills integer arrays and returns them", () => {
    const array = new Uint32Array(64);
    expect(crypto.getRandomValues(array)).toBe(array);
    expect(array.some((value) => value !== 0)).toBe(true);
    crypto.getRandomValues(new BigUint64Array(2));
    crypto.getRandomValues(new Uint8Array(65536));
  });

  test("getRandomValues rejects floats and oversized arrays", () => {
    expect(() => crypto.getRandomValues(new Float64Array(1))).toThrow(DOMException);
    expect(() => crypto.getRandomValues(new Uint8Array(65537))).toThrow(QuotaExceededError);
    expect(() => crypto.getRandomValues(new DataView(new ArrayBuffer(1)))).toThrow(/integer/);
  });

  test("randomUUID is a v4 UUID", () => {
    const uuid = crypto.randomUUID();
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(crypto.randomUUID()).not.toBe(uuid);
  });

  test("is the only Crypto", () => {
    expect(crypto).toBeInstanceOf(Crypto);
    expect(() => new Crypto()).toThrow(TypeError);
    expect(Object.prototype.toString.call(crypto)).toBe("[object Crypto]");
  });
});

describe("navigator", () => {
  test("has a userAgent", () => {
    expect(typeof navigator.userAgent).toBe("string");
  });

  test("is the only Navigator", () => {
    expect(navigator).toBeInstanceOf(Navigator);
    expect(() => new Navigator()).toThrow(TypeError);
    expect(Object.prototype.toString.call(navigator)).toBe("[object Navigator]");
  });
});

describe("console", () => {
  test("levels go to stdout and stderr", async () => {
    const output = await captureOutput(() => {
      console.log("a", 1, true, null, undefined, 2n);
      console.warn("w");
      console.error(new Error("e"));
      console.info();
    });
    expect(output.stdout).toBe("a 1 true null undefined 2n\n");
    expect(output.stderr.startsWith("w\nError: e\n")).toBe(true);
  });

  test("format specifiers", async () => {
    const output = await captureOutput(() => {
      console.log("%s=%d (%i) %f%c %% %o", "x", 4.7, "12px", "1.5", "color: red", "o", "extra");
    });
    expect(output.stdout).toBe("x=4 (12) 1.5 % 'o' extra\n");
  });

  test("is a namespace object", () => {
    const prototype: unknown = Object.getPrototypeOf(console);
    expect(prototype).not.toBe(Object.prototype);
    expect(Object.getPrototypeOf(prototype)).toBe(Object.prototype);
    expect(Object.getOwnPropertyNames(prototype)).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(console, Symbol.toStringTag)).toEqual({
      value: "console",
      writable: false,
      enumerable: false,
      configurable: true,
    });
    expect(Object.prototype.toString.call(console)).toBe("[object console]");
    expect(Object.getOwnPropertyDescriptor(console, "log")).toMatchObject({
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(console.log.length).toBe(0);
    expect(console.table.length).toBe(0);
  });

  test("formats objects, arrays, collections and symbols", async () => {
    const output = await captureOutput(() => {
      class Point {
        x = 1;
        y = 2;
      }
      const circular: { name: string; self?: unknown } = { name: "c" };
      circular.self = circular;
      console.log({ a: 1, "b-c": "two", nested: { deep: { deeper: { deepest: 1 } } } });
      console.log([1, "x", undefined, null, 3n, -0], new Point(), circular);
      console.log(new Map([["k", 1]]), new Set([1]), Symbol("s"), new Uint8Array([1, 2]));
      console.log(
        {
          get g() {
            return 1;
          },
        },
        Object.create(null),
        [, 1],
        () => 1,
        class Named {},
      );
      console.log("%o and %O", { a: [1] }, "s");
      console.log(new Array(200).fill(0));
    });
    expect(output.stdout.split("\n").slice(0, 5)).toEqual([
      "{ a: 1, 'b-c': 'two', nested: { deep: { deeper: [Object] } } }",
      "[ 1, 'x', undefined, null, 3n, -0 ] Point { x: 1, y: 2 } { name: 'c', self: [Circular] }",
      "Map(1) { 'k' => 1 } Set(1) { 1 } Symbol(s) Uint8Array(2) [ 1, 2 ]",
      "{ g: [Getter] } [Object: null prototype] {} [ <1 empty item>, 1 ] [Function (anonymous)] [class Named]",
      "{ a: [ 1 ] } and 's'",
    ]);
    expect(output.stdout).toContain("... 100 more items");
  });

  test("logs any value without throwing, including huge arrays", async () => {
    const output = await captureOutput(() => {
      console.log(Symbol.iterator, new Array(10_000_000));
      console.error("%s %d", Symbol("x"), Symbol("y"));
    });
    expect(output.stdout).toBe(
      "Symbol(Symbol.iterator) [ <100 empty items>, ... 9999900 more items ]\n",
    );
    expect(output.stderr).toBe("Symbol(x) NaN\n");
  });

  test("table lays out rows and columns", async () => {
    const output = await captureOutput(() => {
      console.table([{ a: 1, b: "x" }, { a: 2 }, 3]);
      console.table({ r: { a: 1, b: 2 } }, ["b"]);
      console.table("not tabular");
    });
    expect(output.stdout).toBe(
      [
        "┌─────────┬───┬─────┬────────┐",
        "│ (index) │ a │ b   │ Values │",
        "├─────────┼───┼─────┼────────┤",
        "│ 0       │ 1 │ 'x' │        │",
        "│ 1       │ 2 │     │        │",
        "│ 2       │   │     │ 3      │",
        "└─────────┴───┴─────┴────────┘",
        "┌─────────┬───┐",
        "│ (index) │ b │",
        "├─────────┼───┤",
        "│ r       │ 2 │",
        "└─────────┴───┘",
        "not tabular",
        "",
      ].join("\n"),
    );
  });

  test("dir inspects one value, honouring depth", async () => {
    const output = await captureOutput(() => {
      console.dir("text");
      console.dir({ a: { b: { c: { d: 1 } } } }, { depth: 0 });
      console.dir({ a: { b: { c: { d: 1 } } } }, { depth: null });
    });
    expect(output.stdout).toBe("'text'\n{ a: [Object] }\n{ a: { b: { c: { d: 1 } } } }\n");
  });

  test("assert prepends the message to non-string data", async () => {
    const output = await captureOutput(() => {
      console.assert(false, { a: 1 });
    });
    expect(output.stderr).toBe("Assertion failed { a: 1 }\n");
  });

  test("assert, count, group and timers", async () => {
    const output = await captureOutput(() => {
      console.assert(true, "hidden");
      console.assert(false, "shown %s", "here");
      console.count();
      console.count();
      console.countReset();
      console.count();
      console.countReset("missing");
      console.group("g");
      console.log("inner\nline");
      console.groupEnd();
      console.log("outer");
      console.time("t");
      console.timeLog("t", "data");
      console.timeEnd("t");
      console.timeEnd("t");
    });
    expect(output.stderr).toBe(
      "Assertion failed: shown here\nCount for 'missing' does not exist\nTimer 't' does not exist\n",
    );
    const lines = output.stdout.split("\n");
    expect(lines.slice(0, 7)).toEqual([
      "default: 1",
      "default: 2",
      "default: 1",
      "g",
      "  inner",
      "  line",
      "outer",
    ]);
    expect(lines[7]).toEqual(expect.stringMatching(/^t: \d+\.\d{3}ms data$/));
    expect(lines[8]).toMatch(/^t: \d+\.\d{3}ms$/);
    expect(lines.slice(9)).toEqual([""]);
  });

  test("trace writes a stack to stderr", async () => {
    const output = await captureOutput(() => {
      console.trace("here");
    });
    expect(output.stderr.startsWith("Trace: here\n")).toBe(true);
  });
});
