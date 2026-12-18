import { expect, test, vi } from "vitest";

const original = {
  Controller: globalThis.AbortController,
  Signal: globalThis.AbortSignal,
  any: AbortSignal.any,
  abort: AbortSignal.abort,
  controllerAbort: AbortController.prototype.abort,
  throwIfAborted: AbortSignal.prototype.throwIfAborted,
};
const globals = await import("../../../../../../src/wasi/0.2.x/node/24.x.x/abort-globals.js");

test("preserves conforming Node constructors and methods", () => {
  expect(globals.AbortController).toBe(original.Controller);
  expect(globals.AbortSignal).toBe(original.Signal);
  expect(AbortSignal.any).toBe(original.any);
  expect(AbortSignal.abort).toBe(original.abort);
  expect(AbortController.prototype.abort).toBe(original.controllerAbort);
  expect(AbortSignal.prototype.throwIfAborted).toBe(original.throwIfAborted);
  const controller = new globals.AbortController();
  const combined = globals.AbortSignal.any([controller.signal]);
  controller.abort();
  expect(combined.reason).toBe(controller.signal.reason);
});

test("adds Node error codes to sequence-based AbortSignal.any without replacing other methods", async () => {
  vi.resetModules();
  const nativeAny = vi.spyOn(AbortSignal, "any").mockImplementation((signals) => {
    if (!Array.isArray(signals) || signals.some((signal) => !(signal instanceof AbortSignal))) {
      throw new TypeError("Expected a sequence");
    }
    return original.any.call(AbortSignal, signals);
  });
  try {
    await import("../../../../../../src/wasi/0.2.x/node/24.x.x/abort-globals.js");
    const first = AbortSignal.abort("first");
    for (const signals of [undefined, null, {}, [null], [{}], [first, {}]]) {
      expect(() => Reflect.apply(AbortSignal.any, AbortSignal, [signals])).toThrow(
        expect.objectContaining({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" }),
      );
    }
    expect(AbortSignal.any([]).aborted).toBe(false);
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal]);
    controller.abort();
    expect(combined.reason).toBe(controller.signal.reason);
    expect(AbortSignal.abort).toBe(original.abort);
    expect(AbortController.prototype.abort).toBe(original.controllerAbort);
    expect(AbortSignal.prototype.throwIfAborted).toBe(original.throwIfAborted);
  } finally {
    nativeAny.mockRestore();
  }
});
