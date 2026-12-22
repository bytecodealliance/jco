import { expect, test } from "vitest";

import { Navigator, navigator } from "../../../src/wintertc/navigator.js";

test("navigator reports a user agent", () => {
  expect(navigator).toBeInstanceOf(Navigator);
  expect(navigator.userAgent).toBe("jco-std-wintertc");
  expect(Object.prototype.toString.call(navigator)).toBe("[object Navigator]");
});

test("Navigator can't be constructed", () => {
  expect(() => new Navigator()).toThrow(TypeError);
});
