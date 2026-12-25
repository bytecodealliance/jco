import { waitFor } from "wasi:clocks/monotonic-clock@0.3.0";

import { describe, expect, test } from "vitest";

import { monotonicNow, PendingSleep } from "../../../src/wintertc/internal/monotonic-clock.js";
import { callUntilBlocked } from "../../../src/wintertc/internal/wit.js";
import { queueMicrotask } from "../../../src/wintertc/microtask.js";
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from "../../../src/wintertc/timers.js";
import { sleep } from "../component/harness/host.js";

/**
 * Wait on the test harness's own `wait-for` call, independent of the timers under test.
 *
 * @param ms - Delay.
 * @returns Resolves after the delay.
 */
function wait(ms: number): Promise<void> {
  return sleep(ms).done;
}

describe("timers", () => {
  test("setTimeout passes arguments and returns positive ids", async () => {
    const seen: string[] = [];
    const id = setTimeout((a: string, b: number) => seen.push(`${a}${b}`), 1, "x", 1);
    expect(id).toBeGreaterThan(0);
    await wait(30);
    expect(seen).toEqual(["x1"]);
  });

  test("callbacks run in deadline order, ties in call order", async () => {
    const order: number[] = [];
    setTimeout(() => order.push(3), 20);
    setTimeout(() => order.push(1), 0);
    setTimeout(() => order.push(2), 0);
    await wait(60);
    expect(order).toEqual([1, 2, 3]);
  });

  test("clearTimeout cancels", async () => {
    let ran = false;
    const id = setTimeout(() => {
      ran = true;
    }, 5);
    clearTimeout(id);
    clearTimeout(123456);
    await wait(30);
    expect(ran).toBe(false);
  });

  test("setInterval repeats until cleared, clamped after nesting", async () => {
    let count = 0;
    const id = setInterval(() => {
      count++;
      if (count === 8) {
        clearInterval(id);
      }
    }, 0);
    await wait(150);
    expect(count).toBe(8);
  });

  test("microtasks run between timer callbacks", async () => {
    const order: string[] = [];
    setTimeout(() => {
      order.push("t1");
      queueMicrotask(() => order.push("m1"));
    }, 0);
    setTimeout(() => order.push("t2"), 0);
    await wait(40);
    expect(order).toEqual(["t1", "m1", "t2"]);
  });

  test("string handlers are rejected", () => {
    expect(() => setTimeout("code" as unknown as () => void, 0)).toThrow(TypeError);
  });

  test("arguments of any type are passed through", async () => {
    const seen: unknown[] = [];
    const marker = Symbol("marker");
    setTimeout((...args: unknown[]) => seen.push(...args), 0, undefined, null, marker, 1n);
    await wait(30);
    expect(seen).toEqual([undefined, null, marker, 1n]);
  });

  test("an exception that can't be described doesn't stop later timers", async () => {
    let ran = false;
    setTimeout(() => {
      throw Object.create(null);
    }, 0);
    setTimeout(() => {
      ran = true;
    }, 5);
    await wait(40);
    expect(ran).toBe(true);
  });

  test("non-Error exceptions from callbacks are reported unchanged", async () => {
    const { errorTarget } = await import("../../../src/wintertc/report-error.js");
    const thrown = { reason: "not an Error" };
    let seen: unknown = null;
    const onError = (event: { error: unknown; preventDefault(): void }): void => {
      seen = event.error;
      event.preventDefault();
    };
    errorTarget().addEventListener("error", onError);
    setTimeout(() => {
      throw thrown;
    }, 0);
    await wait(30);
    errorTarget().removeEventListener("error", onError);
    expect(seen).toBe(thrown);
  });
});

// Whether clearing timers cancels the host wait can't be observed from inside a command
// component (wasmtime ends the process when `run` returns, pending waits or not). These tests
// check the scheduling that re-arms the wait.
describe("timers share one host wait", () => {
  test("an earlier timer runs first; clearing the earliest re-arms for the next", async () => {
    const order: string[] = [];
    const late = setTimeout(() => order.push("late"), 80);
    setTimeout(() => order.push("later"), 120);
    setTimeout(() => order.push("early"), 5);
    await wait(40);
    expect(order).toEqual(["early"]);
    clearTimeout(late);
    await wait(130);
    expect(order).toEqual(["early", "later"]);
  });

  test("timers run by deadline, whatever order they were set and cleared in", async () => {
    const order: number[] = [];
    const ids = [40, 10, 30, 20, 10, 50].map((ms, i) => setTimeout(() => order.push(i), ms));
    clearTimeout(ids[2]);
    clearTimeout(ids[1]);
    await wait(100);
    expect(order).toEqual([4, 3, 0, 5]);
  });

  test("a timer set after all others were cleared still runs", async () => {
    const order: string[] = [];
    clearTimeout(setTimeout(() => order.push("cleared"), 10));
    clearInterval(setInterval(() => order.push("cleared interval"), 10));
    setTimeout(() => order.push("ran"), 20);
    await wait(60);
    expect(order).toEqual(["ran"]);
  });
});

describe("PendingSleep (the wasi:clocks wait behind the timers)", () => {
  test("done resolves after the delay", async () => {
    const start = monotonicNow();
    await new PendingSleep(10).done;
    expect(monotonicNow() - start).toBeGreaterThanOrEqual(9);
  });

  test("a cancelled wait never resolves", async () => {
    const pending = new PendingSleep(5);
    let resolved = false;
    void pending.done.then(() => {
      resolved = true;
    });
    pending.cancel();
    pending.cancel();
    await wait(30);
    expect(resolved).toBe(false);
  });
});

describe("queueMicrotask", () => {
  test("reports exceptions to the error target", async () => {
    const { errorTarget } = await import("../../../src/wintertc/report-error.js");
    let message = "";
    const onError = (event: { message: string; preventDefault(): void }): void => {
      message = event.message;
      event.preventDefault();
    };
    errorTarget().addEventListener("error", onError);
    queueMicrotask(() => {
      throw new Error("from microtask");
    });
    await wait(5);
    errorTarget().removeEventListener("error", onError);
    expect(message).toBe("from microtask");
  });

  test("rejects non-functions", () => {
    expect(() => queueMicrotask(null as unknown as () => void)).toThrow(TypeError);
  });
});

describe("timers run after queued promise jobs", () => {
  test("setTimeout(fn, 0) waits for promise jobs already queued and those they queue", async () => {
    const log: string[] = [];
    setTimeout(() => log.push("timer"), 0);
    let chain = Promise.resolve();
    for (let i = 0; i < 30; i++) {
      chain = chain.then(() => {
        log.push(String(i));
      });
    }
    await sleep(50).done;
    expect(log.indexOf("timer")).toBe(30);
  });
});

// A zero-length `wait-for` never blocks, like a 1 ms one that a busy host finishes late.
describe("callUntilBlocked", () => {
  test("repeats calls that finish without blocking, so queued promise jobs run first", async () => {
    const log: string[] = [];
    let calls = 0;
    const call = callUntilBlocked(() => waitFor(++calls < 3 ? 0n : 5_000_000n));
    const done = call.then(() => log.push("call"));
    let chain = Promise.resolve();
    for (let i = 0; i < 30; i++) {
      chain = chain.then(() => {
        log.push(String(i));
      });
    }
    await Promise.all([chain, done]);
    expect(calls).toBe(3);
    expect(log.indexOf("call")).toBe(30);
  });

  test("gives up when no call blocks", async () => {
    let calls = 0;
    await callUntilBlocked(() => {
      calls++;
      return waitFor(0n);
    });
    expect(calls).toBe(10);
  });
});
