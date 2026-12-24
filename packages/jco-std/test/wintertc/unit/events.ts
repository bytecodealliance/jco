import { describe, expect, test } from "vitest";

import { DOMException, QuotaExceededError } from "../../../src/wintertc/dom-exception.js";
import { AbortController } from "../../../src/wintertc/abort.js";
import {
  CustomEvent,
  ErrorEvent,
  Event,
  EventTarget,
  PromiseRejectionEvent,
} from "../../../src/wintertc/events.js";
import type { EventHandler, EventListenerObject } from "../../../src/wintertc/events.js";
import { performance } from "../../../src/wintertc/performance.js";
import { errorTarget, reportError } from "../../../src/wintertc/report-error.js";

describe("DOMException", () => {
  test("names map to legacy codes", () => {
    const error = new DOMException("gone", "NotFoundError");
    expect(error.name).toBe("NotFoundError");
    expect(error.message).toBe("gone");
    expect(error.code).toBe(8);
    expect(new DOMException("x", "DataCloneError").code).toBe(25);
    expect(new DOMException("x", "EncodingError").code).toBe(0);
    expect(new DOMException().name).toBe("Error");
    expect(new DOMException().message).toBe("");
  });

  test("is an Error with constants on the class and instances", () => {
    const error = new DOMException("m", "AbortError");
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toBe("AbortError: m");
    expect(DOMException.ABORT_ERR).toBe(20);
    expect(error.TIMEOUT_ERR).toBe(23);
    expect(Object.prototype.hasOwnProperty.call(error, "message")).toBe(false);
    expect(Object.prototype.toString.call(error)).toBe("[object DOMException]");
    expect(Object.prototype.toString.call(new QuotaExceededError())).toBe(
      "[object QuotaExceededError]",
    );
  });

  test("QuotaExceededError", () => {
    const plain = new QuotaExceededError("full");
    expect(plain).toBeInstanceOf(DOMException);
    expect(plain.name).toBe("QuotaExceededError");
    expect(plain.code).toBe(22);
    expect(plain.quota).toBe(null);
    expect(plain.requested).toBe(null);
    const detailed = new QuotaExceededError("full", { quota: 10, requested: 12 });
    expect(detailed.quota).toBe(10);
    expect(detailed.requested).toBe(12);
    expect(() => new QuotaExceededError("", { quota: 10, requested: 5 })).toThrow(RangeError);
    expect(() => new QuotaExceededError("", { quota: -1 })).toThrow(RangeError);
  });
});

/** Created while the component is built. */
const moduleScopeEvent = new Event("module");

describe("Event", () => {
  test("an event created at module scope doesn't set the time origin", () => {
    expect(performance.now()).toBeGreaterThanOrEqual(0);
    expect(moduleScopeEvent.timeStamp).toBeGreaterThanOrEqual(0);
  });

  test("timeStamp is the time of the first dispatch and doesn't change", () => {
    const event = new Event("x");
    const before = performance.now();
    new EventTarget().dispatchEvent(event);
    const after = performance.now();
    const stamp = event.timeStamp;
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);
    new EventTarget().dispatchEvent(event);
    expect(event.timeStamp).toBe(stamp);
  });

  test("constructor and init dictionary", () => {
    const event = new Event("foo", { bubbles: true, cancelable: true });
    expect(event.type).toBe("foo");
    expect(event.bubbles).toBe(true);
    expect(event.cancelable).toBe(true);
    expect(event.composed).toBe(false);
    expect(event.eventPhase).toBe(Event.NONE);
    expect(event.isTrusted).toBe(false);
    expect(event.target).toBe(null);
    expect(event.composedPath()).toEqual([]);
  });

  test("a missing type throws TypeError", () => {
    const construct = Event as unknown as new () => Event;
    expect(() => new construct()).toThrow(TypeError);
    expect(new Event(undefined as unknown as string).type).toBe("undefined");
    const event = new Event("x");
    const init = event.initEvent as unknown as (this: Event) => void;
    expect(() => init.call(event)).toThrow(TypeError);
  });

  test("isTrusted is an own unforgeable accessor shared by all events", () => {
    const first = Object.getOwnPropertyDescriptor(new Event("x"), "isTrusted");
    const second = Object.getOwnPropertyDescriptor(new CustomEvent("y"), "isTrusted");
    expect(typeof first?.get).toBe("function");
    expect(first?.get).toBe(second?.get);
    expect(first?.configurable).toBe(false);
    expect(first?.enumerable).toBe(true);
    expect("isTrusted" in Event.prototype).toBe(false);
  });

  test("Symbol.toStringTag names each interface", () => {
    const tag = (value: object): string => Object.prototype.toString.call(value);
    expect(tag(new Event("x"))).toBe("[object Event]");
    expect(tag(new CustomEvent("x"))).toBe("[object CustomEvent]");
    expect(tag(new ErrorEvent("x"))).toBe("[object ErrorEvent]");
    expect(tag(new PromiseRejectionEvent("x", { promise: Promise.resolve() }))).toBe(
      "[object PromiseRejectionEvent]",
    );
    expect(tag(new EventTarget())).toBe("[object EventTarget]");
  });

  test("preventDefault only affects cancelable events", () => {
    const plain = new Event("a");
    plain.preventDefault();
    expect(plain.defaultPrevented).toBe(false);
    const cancelable = new Event("a", { cancelable: true });
    cancelable.returnValue = false;
    expect(cancelable.defaultPrevented).toBe(true);
  });

  test("CustomEvent carries detail", () => {
    expect(new CustomEvent("x").detail).toBe(null);
    const value = { any: "thing" };
    expect(new CustomEvent("x", { detail: value }).detail).toBe(value);
    expect(new CustomEvent<number>("x", { detail: 5 }).detail).toBe(5);
    const event = new CustomEvent<string>("x");
    event.initCustomEvent("y", false, false, "d");
    expect(event.type).toBe("y");
    expect(event.detail).toBe("d");
  });

  test("ErrorEvent and PromiseRejectionEvent", () => {
    const error = new Error("boom");
    const event = new ErrorEvent("error", { message: "boom", lineno: 3, error });
    expect(event.message).toBe("boom");
    expect(event.lineno).toBe(3);
    expect(event.colno).toBe(0);
    expect(event.filename).toBe("");
    expect(event.error).toBe(error);

    expect(new ErrorEvent("error", { error: "a string" }).error).toBe("a string");
    expect(new ErrorEvent("error").error).toBe(undefined);

    const promise = Promise.resolve(1);
    const rejection = new PromiseRejectionEvent("unhandledrejection", { promise });
    expect(rejection.promise).toBe(promise);
    expect(rejection.reason).toBe(undefined);
    expect(new PromiseRejectionEvent("unhandledrejection", { promise, reason: 42 }).reason).toBe(
      42,
    );
    const construct = PromiseRejectionEvent as unknown as new (
      type: string,
      init?: object,
    ) => PromiseRejectionEvent;
    expect(() => new construct("x")).toThrow(TypeError);
    expect(() => new construct("x", {})).toThrow(TypeError);
  });
});

describe("EventTarget", () => {
  test("dispatches to listeners in order with this, target and phase", () => {
    const target = new EventTarget();
    const calls: string[] = [];
    target.addEventListener("x", function (this: EventTarget, event) {
      expect(this).toBe(target);
      expect(event.target).toBe(target);
      expect(event.currentTarget).toBe(target);
      expect(event.eventPhase).toBe(Event.AT_TARGET);
      expect(event.composedPath()).toEqual([target]);
      calls.push("a");
    });
    target.addEventListener("x", () => calls.push("b"));
    target.addEventListener("y", () => calls.push("other"));
    const event = new Event("x");
    expect(target.dispatchEvent(event)).toBe(true);
    expect(calls).toEqual(["a", "b"]);
    expect(event.currentTarget).toBe(null);
    expect(event.target).toBe(target);
    expect(event.eventPhase).toBe(Event.NONE);
  });

  test("subclasses can use any member name", () => {
    /** Members named like `EventTarget`'s own state. */
    class Store extends EventTarget {
      listeners = new Set<string>();
      handlers = 1;
      find(): string {
        return "row";
      }
      invoke(): string {
        return "invoked";
      }
    }
    const store = new Store();
    let count = 0;
    store.addEventListener("x", () => count++);
    store.dispatchEvent(new Event("x"));
    expect(count).toBe(1);
    expect(Object.keys(new EventTarget())).toEqual([]);
  });

  test("ignores duplicates and removes by type, callback and capture", () => {
    const target = new EventTarget();
    let count = 0;
    const listener = (): void => {
      count++;
    };
    target.addEventListener("x", listener);
    target.addEventListener("x", listener);
    target.addEventListener("x", listener, true);
    target.dispatchEvent(new Event("x"));
    expect(count).toBe(2);
    target.removeEventListener("x", listener, { capture: true });
    target.dispatchEvent(new Event("x"));
    expect(count).toBe(3);
    target.removeEventListener("x", listener);
    target.dispatchEvent(new Event("x"));
    expect(count).toBe(3);
  });

  test("once, passive and signal options", () => {
    const target = new EventTarget();
    let onceCount = 0;
    target.addEventListener("x", () => onceCount++, { once: true });
    target.addEventListener(
      "x",
      (event) => {
        event.preventDefault();
        expect(event.defaultPrevented).toBe(false);
      },
      { passive: true },
    );
    const controller = new AbortController();
    let signalCount = 0;
    target.addEventListener("x", () => signalCount++, { signal: controller.signal });

    expect(target.dispatchEvent(new Event("x", { cancelable: true }))).toBe(true);
    controller.abort();
    target.dispatchEvent(new Event("x"));
    expect(onceCount).toBe(1);
    expect(signalCount).toBe(1);
  });

  test("stopImmediatePropagation and cancellation", () => {
    const target = new EventTarget();
    const calls: number[] = [];
    target.addEventListener("x", (event) => {
      calls.push(1);
      event.preventDefault();
      event.stopImmediatePropagation();
    });
    target.addEventListener("x", () => calls.push(2));
    expect(target.dispatchEvent(new Event("x", { cancelable: true }))).toBe(false);
    expect(calls).toEqual([1]);
  });

  test("listeners removed during dispatch are skipped; added ones wait", () => {
    const target = new EventTarget();
    const calls: string[] = [];
    const second = (): void => {
      calls.push("second");
    };
    target.addEventListener("x", () => {
      calls.push("first");
      target.removeEventListener("x", second);
      target.addEventListener("x", () => calls.push("late"));
    });
    target.addEventListener("x", second);
    target.dispatchEvent(new Event("x"));
    expect(calls).toEqual(["first"]);
  });

  test("redispatching during dispatch throws InvalidStateError", () => {
    const target = new EventTarget();
    const event = new Event("x");
    let thrown: unknown = null;
    target.addEventListener("x", () => {
      try {
        target.dispatchEvent(event);
      } catch (e) {
        thrown = e;
      }
    });
    target.dispatchEvent(event);
    expect(thrown).toBeInstanceOf(DOMException);
    expect((thrown as DOMException | null)?.name).toBe("InvalidStateError");
  });

  test("listener exceptions are reported and do not stop dispatch", () => {
    const target = new EventTarget();
    const errors: ErrorEvent[] = [];
    const onError = (event: ErrorEvent): void => {
      errors.push(event);
      event.preventDefault();
    };
    errorTarget().addEventListener("error", onError);
    let after = false;
    target.addEventListener("x", () => {
      throw new Error("listener failed");
    });
    target.addEventListener("x", () => {
      after = true;
    });
    target.dispatchEvent(new Event("x"));
    errorTarget().removeEventListener("error", onError);
    expect(after).toBe(true);
    expect(errors.length).toBe(1);
    expect(errors[0]?.message).toBe("listener failed");
    expect(errors[0]?.isTrusted).toBe(true);
  });

  test("an exception that can't be described doesn't break dispatch", () => {
    const hostile = new Error("hostile");
    Object.defineProperty(hostile, "stack", {
      get(): string {
        throw new Error("stack");
      },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const exception of [hostile, revoked.proxy, Object.create(null)]) {
      const target = new EventTarget();
      const event = new Event("x");
      let after = 0;
      target.addEventListener("x", () => {
        throw exception;
      });
      target.addEventListener("x", () => after++);
      target.dispatchEvent(event);
      target.dispatchEvent(event);
      expect(after).toBe(2);
    }
  });

  test("reportError fires a cancelable error event for any value", () => {
    const error = new Error("reported");
    const seen: unknown[] = [];
    const messages: string[] = [];
    const onError = (event: ErrorEvent): void => {
      seen.push(event.error);
      messages.push(event.message);
      event.preventDefault();
    };
    errorTarget().addEventListener("error", onError);
    reportError(error);
    reportError("plain string");
    reportError(undefined);
    errorTarget().removeEventListener("error", onError);
    expect(seen).toEqual([error, "plain string", undefined]);
    expect(messages).toEqual(["reported", "plain string", "undefined"]);

    const report = reportError as unknown as () => void;
    expect(() => report()).toThrow(TypeError);
  });

  test("non-Error exceptions from listeners are reported unchanged", () => {
    const target = new EventTarget();
    const thrown = { code: 7 };
    let seen: unknown = null;
    const onError = (event: ErrorEvent): void => {
      seen = event.error;
      event.preventDefault();
    };
    errorTarget().addEventListener("error", onError);
    target.addEventListener("x", () => {
      throw thrown;
    });
    target.dispatchEvent(new Event("x"));
    errorTarget().removeEventListener("error", onError);
    expect(seen).toBe(thrown);
  });

  test("listener objects have handleEvent looked up on each call", () => {
    const target = new EventTarget();
    const calls: string[] = [];
    const listener = {
      handleEvent(this: unknown, event: Event): void {
        expect(this).toBe(listener);
        calls.push(`first:${event.type}`);
      },
    };
    target.addEventListener("x", listener);
    target.addEventListener("x", listener);
    target.dispatchEvent(new Event("x"));
    listener.handleEvent = function (this: unknown): void {
      calls.push("replaced");
    };
    target.dispatchEvent(new Event("x"));
    target.removeEventListener("x", listener);
    target.dispatchEvent(new Event("x"));
    expect(calls).toEqual(["first:x", "replaced"]);
  });

  test("a listener object without a callable handleEvent reports a TypeError", () => {
    const target = new EventTarget();
    let seen: unknown = null;
    const onError = (event: ErrorEvent): void => {
      seen = event.error;
      event.preventDefault();
    };
    errorTarget().addEventListener("error", onError);
    target.addEventListener("x", {} as EventListenerObject);
    target.dispatchEvent(new Event("x"));
    errorTarget().removeEventListener("error", onError);
    expect(seen).toBeInstanceOf(TypeError);
  });

  test("arguments are converted as WebIDL specifies", () => {
    const target = new EventTarget();
    const add = target.addEventListener as unknown as (
      this: EventTarget,
      ...args: unknown[]
    ) => void;
    expect(() => add.call(target, "x")).toThrow(TypeError);
    expect(() => add.call(target, "x", "not an object")).toThrow(TypeError);
    expect(() => add.call(target, "x", null)).not.toThrow();
    expect(() => add.call(target, Symbol("x"), null)).toThrow(TypeError);
    let read = false;
    const options = {
      get passive(): boolean {
        read = true;
        return false;
      },
    };
    target.addEventListener("x", null, options);
    expect(read).toBe(true);
    for (const signal of [null, {}, 5]) {
      expect(() => add.call(target, "x", () => {}, { signal })).toThrow(TypeError);
    }
    const construct = Event as unknown as new (...args: unknown[]) => Event;
    expect(() => new construct(Symbol("x"))).toThrow(TypeError);
    expect(() => new construct("x", 5)).toThrow(TypeError);
    expect(new construct("x", null).bubbles).toBe(false);
    const dispatch = target.dispatchEvent as unknown as (this: EventTarget) => boolean;
    expect(() => dispatch.call(target)).toThrow(TypeError);
  });

  test("an event handler returning false cancels the event", () => {
    /** A target with an `onping` event handler attribute. */
    class Pinger extends EventTarget {
      /** Handler for `ping`. */
      get onping(): EventHandler<Event, Pinger> {
        return this.getEventHandler<Event, Pinger>("ping");
      }

      set onping(handler: EventHandler<Event, Pinger>) {
        this.setEventHandler<Event, Pinger>("ping", handler);
      }
    }
    const target = new Pinger();
    let self: unknown = null;
    target.onping = function (): boolean {
      // The test checks what `this` the handler is called with.
      // oxlint-disable-next-line typescript/no-this-alias
      self = this;
      return false;
    };
    expect(target.dispatchEvent(new Event("ping", { cancelable: true }))).toBe(false);
    expect(self).toBe(target);
    expect(target.dispatchEvent(new Event("ping"))).toBe(true);

    target.onping = (): number => 0;
    expect(target.dispatchEvent(new Event("ping", { cancelable: true }))).toBe(true);

    const nonCallable = { not: "callable" } as unknown as EventHandler<Event, Pinger>;
    target.onping = nonCallable;
    expect(target.onping).toBe(nonCallable);
    expect(target.dispatchEvent(new Event("ping", { cancelable: true }))).toBe(true);
    target.onping = 5 as unknown as EventHandler<Event, Pinger>;
    expect(target.onping).toBe(null);
  });
});
