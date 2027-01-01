/**
 * Tests for `getRandomValues()` and `randomUUID()` as functions. This file doesn't import `crypto`,
 * so its component needs nothing but WASI from its host.
 */
import { describe, expect, test } from "vitest";

import { getRandomValues, randomUUID } from "../../../src/wintertc/random.js";

describe("random", () => {
  test("getRandomValues fills and returns its argument", () => {
    const bytes = new Uint8Array(64);
    expect(getRandomValues(bytes)).toBe(bytes);
    expect(bytes.some((byte) => byte !== 0)).toBe(true);
  });

  test("getRandomValues rejects other views and large requests", () => {
    expect(() => getRandomValues(new Float32Array(4) as never)).toThrow(
      expect.objectContaining({ name: "TypeMismatchError" }),
    );
    expect(() => getRandomValues(new Uint8Array(65537))).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" }),
    );
  });

  test("randomUUID returns version 4 UUIDs", () => {
    const uuid = randomUUID();
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(randomUUID()).not.toBe(uuid);
  });
});
