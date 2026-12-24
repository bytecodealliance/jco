import { describe, expect, test } from "vitest";

import { AbortController, AbortSignal } from "../../../src/wintertc/abort.js";
import { DOMException } from "../../../src/wintertc/dom-exception.js";
import { Event, EventTarget } from "../../../src/wintertc/events.js";
import { setTimeout } from "../../../src/wintertc/timers.js";

describe("AbortController", () => {
  test("aborts with a default AbortError", () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const events: Event[] = [];
    signal.addEventListener("abort", (event) => events.push(event));
    expect(signal.aborted).toBe(false);
    expect(signal.reason).toBe(undefined);
    signal.throwIfAborted();

    controller.abort();
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(DOMException);
    expect(reasonName(signal)).toBe("AbortError");
    expect(events.length).toBe(1);
    expect(events[0]?.isTrusted).toBe(true);
    expect(() => signal.throwIfAborted()).toThrow(signal.reason as Error);

    controller.abort(new Error("again"));
    expect(events.length).toBe(1);
    expect(reasonName(signal)).toBe("AbortError");
  });

  test("reasons are any value, kept as given", () => {
    for (const reason of ["text", 42, null, { custom: true }]) {
      const controller = new AbortController();
      controller.abort(reason);
      expect(controller.signal.reason).toBe(reason);
      let thrown: unknown = undefined;
      try {
        controller.signal.throwIfAborted();
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBe(reason);
    }
  });

  test("signals can't be constructed directly", () => {
    const construct = AbortSignal as unknown as new () => AbortSignal;
    expect(() => new construct()).toThrow(TypeError);
  });

  test("Symbol.toStringTag", () => {
    const controller = new AbortController();
    expect(Object.prototype.toString.call(controller)).toBe("[object AbortController]");
    expect(Object.prototype.toString.call(controller.signal)).toBe("[object AbortSignal]");
  });

  test("onabort runs with a custom reason", () => {
    const controller = new AbortController();
    const reason = new Error("why");
    let seen: unknown;
    controller.signal.onabort = (): void => {
      seen = controller.signal.reason;
    };
    expect(typeof controller.signal.onabort).toBe("function");
    controller.abort(reason);
    expect(seen).toBe(reason);
  });
});

describe("AbortSignal statics", () => {
  test("abort() returns an aborted signal", () => {
    const reason = new Error("r");
    expect(AbortSignal.abort(reason).reason).toBe(reason);
    expect(reasonName(AbortSignal.abort())).toBe("AbortError");
    expect(AbortSignal.abort("str").reason).toBe("str");
  });

  test("timeout() aborts with TimeoutError", async () => {
    const signal = AbortSignal.timeout(5);
    expect(signal.aborted).toBe(false);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    expect(reasonName(signal)).toBe("TimeoutError");
    expect(() => AbortSignal.timeout(-1)).toThrow(TypeError);
    expect(() => AbortSignal.timeout(NaN)).toThrow(TypeError);
    expect(AbortSignal.timeout(-0.5).aborted).toBe(false);
  });

  test("any() follows the first source to abort and detaches", () => {
    const a = new AbortController();
    const b = new AbortController();
    const any = AbortSignal.any([a.signal, b.signal]);
    const nested = AbortSignal.any([any]);
    const order: string[] = [];
    a.signal.addEventListener("abort", () => order.push("a"));
    any.addEventListener("abort", () => order.push("any"));
    nested.addEventListener("abort", () => order.push("nested"));
    const reason = new Error("b");
    b.abort(reason);
    expect(any.reason).toBe(reason);
    expect(nested.reason).toBe(reason);
    expect(order).toEqual(["any", "nested"]);
    a.abort();
    expect(order).toEqual(["any", "nested", "a"]);
    expect(any.reason).toBe(reason);

    const already = AbortSignal.any([AbortSignal.abort(reason)]);
    expect(already.aborted).toBe(true);
    expect(already.reason).toBe(reason);
  });

  test("any() takes any iterable of signals", () => {
    const a = new AbortController();
    const any = AbortSignal.any(new Set([a.signal, a.signal]));
    a.abort("why");
    expect(any.reason).toBe("why");

    const any2 = AbortSignal.any as unknown as (signals: unknown) => AbortSignal;
    expect(() => any2([{}])).toThrow(TypeError);
    expect(() => any2(5)).toThrow(TypeError);
    expect(AbortSignal.any([]).aborted).toBe(false);
  });
});

describe("AbortSignal.any() and garbage collection", () => {
  /**
   * Let the current job end, so weak references made in it may be cleared, then collect.
   *
   * QuickJS frees objects by reference counting as soon as they are unreachable, and runs its
   * cycle collector once enough has been allocated; allocating cyclic garbage triggers it, since
   * componentize-qjs exposes no `gc()`.
   *
   * @returns Resolves after the collections.
   */
  async function collect(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      for (let j = 0; j < 100_000; j++) {
        const a: { b?: object } = {};
        a.b = { a };
      }
    }
  }

  test("an unobserved dependent is not kept alive by its source", async () => {
    const source = new AbortController();
    const ref = (() => new WeakRef(AbortSignal.any([source.signal])))();
    await collect();
    expect(ref.deref()).toBe(undefined);
    source.abort();
  });

  test("an observed dependent is kept alive while its source lives", async () => {
    const source = new AbortController();
    let fired = 0;
    (() => {
      AbortSignal.any([source.signal]).addEventListener("abort", () => fired++);
    })();
    let handlerFired = 0;
    (() => {
      AbortSignal.any([source.signal]).onabort = (): void => {
        handlerFired++;
      };
    })();
    await collect();
    source.abort();
    expect(fired).toBe(1);
    expect(handlerFired).toBe(1);
  });

  test("a dependent is released once nothing observes it", async () => {
    const source = new AbortController();
    const ref = (() => {
      const dependent = AbortSignal.any([source.signal]);
      const listener = (): void => {};
      dependent.addEventListener("abort", listener);
      dependent.removeEventListener("abort", listener);
      return new WeakRef(dependent);
    })();
    await collect();
    expect(ref.deref()).toBe(undefined);
  });

  test("a signal doesn't keep listeners that were removed", async () => {
    const source = new AbortController();
    const refs = (() => {
      const target = new EventTarget();
      const removed = (): void => {};
      const once = (): void => {};
      target.addEventListener("x", removed, { signal: source.signal });
      target.removeEventListener("x", removed);
      target.addEventListener("x", once, { signal: source.signal, once: true });
      target.dispatchEvent(new Event("x"));
      return [new WeakRef(removed), new WeakRef(once), new WeakRef(target)];
    })();
    await collect();
    expect(refs.map((ref) => ref.deref())).toEqual([undefined, undefined, undefined]);
    source.abort();
  });

  test("a dependent does not keep its sources alive", async () => {
    const holder: { dependent: AbortSignal | null } = { dependent: null };
    const ref = (() => {
      const source = new AbortController();
      holder.dependent = AbortSignal.any([source.signal]);
      return new WeakRef(source.signal);
    })();
    await collect();
    expect(ref.deref()).toBe(undefined);
    // `any()` of a dependent whose sources were collected never aborts.
    const dependent = holder.dependent;
    expect(dependent).not.toBe(null);
    if (dependent !== null) {
      expect(AbortSignal.any([dependent]).aborted).toBe(false);
    }
  });
});

/**
 * The `name` of an aborted signal's reason, when it is an `Error`.
 *
 * @param signal - The signal.
 * @returns The name, or `undefined`.
 */
function reasonName(signal: AbortSignal): string | undefined {
  const reason = signal.reason;
  return reason instanceof Error ? reason.name : undefined;
}

describe("AbortSignal.timeout(0)", () => {
  test("aborts after promise jobs that were already queued", async () => {
    const log: string[] = [];
    const signal = AbortSignal.timeout(0);
    signal.addEventListener("abort", () => log.push("abort"));
    let chain = Promise.resolve();
    for (let i = 0; i < 20; i++) {
      chain = chain.then(() => {
        log.push(String(i));
      });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(log.indexOf("abort")).toBe(20);
  });
});
