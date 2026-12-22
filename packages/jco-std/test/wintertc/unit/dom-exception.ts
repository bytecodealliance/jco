import { describe, expect, test } from "vitest";

import { DOMException, QuotaExceededError } from "../../../src/wintertc/dom-exception.js";

describe("DOMException", () => {
  test("has a name, message and legacy code", () => {
    const error = new DOMException("stopped", "AbortError");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("AbortError");
    expect(error.message).toBe("stopped");
    expect(error.code).toBe(20);
    expect(String(error)).toBe("AbortError: stopped");
    expect(Object.prototype.toString.call(error)).toBe("[object DOMException]");
  });

  test("defaults to an empty message and the name Error", () => {
    const error = new DOMException();
    expect(error.name).toBe("Error");
    expect(error.message).toBe("");
    expect(error.code).toBe(0);
  });

  test("exposes no internal state", () => {
    const error = new DOMException("m", "AbortError");
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify(error)).toBe("{}");
  });

  test("converts arguments as WebIDL does", () => {
    expect(new DOMException(null as unknown as string).message).toBe("null");
    const symbol = Symbol("s") as unknown as string;
    expect(() => new DOMException(symbol)).toThrow(TypeError);
    expect(() => new DOMException("m", symbol)).toThrow(TypeError);
  });

  test("has constants that can't be overwritten", () => {
    expect(DOMException.ABORT_ERR).toBe(20);
    expect(new DOMException().ABORT_ERR).toBe(20);
    expect(() => {
      (DOMException as unknown as Record<string, number>).ABORT_ERR = 5;
    }).toThrow(TypeError);
    expect(DOMException.ABORT_ERR).toBe(20);
  });
});

describe("QuotaExceededError", () => {
  test("is a DOMException with the quota and the amount requested", () => {
    const error = new QuotaExceededError("full", { quota: 5, requested: 8 });
    expect(error).toBeInstanceOf(DOMException);
    expect(error.name).toBe("QuotaExceededError");
    expect(error.code).toBe(22);
    expect(error.quota).toBe(5);
    expect(error.requested).toBe(8);
    expect(new QuotaExceededError().quota).toBe(null);
    expect(new QuotaExceededError().requested).toBe(null);
  });

  test("rejects invalid amounts", () => {
    for (const quota of [NaN, Infinity, 5n as unknown as number]) {
      expect(() => new QuotaExceededError("", { quota })).toThrow(TypeError);
    }
    expect(() => new QuotaExceededError("", { quota: -1 })).toThrow(RangeError);
    expect(() => new QuotaExceededError("", { requested: -1 })).toThrow(RangeError);
    expect(() => new QuotaExceededError("", { quota: 5, requested: 1 })).toThrow(RangeError);
    expect(() => new QuotaExceededError("", 5 as unknown as object)).toThrow(TypeError);
  });
});
