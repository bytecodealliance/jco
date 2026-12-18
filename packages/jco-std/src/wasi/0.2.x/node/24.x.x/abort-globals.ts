import { invalidArgType } from "./errors/core.js";

/**
 * Keep native signal identities and dependency tracking. Older StarlingMonkey
 * versions take variadic arguments; newer ones accept a sequence but throw
 * plain TypeErrors instead of Node's ERR_INVALID_ARG_TYPE.
 */
function installAbortCompatibility(): void {
  const Controller = globalThis.AbortController;
  const Signal = globalThis.AbortSignal;
  if (!Controller || !Signal || typeof Signal.any !== "function") {
    return;
  }
  const nativeAny = Signal.any;
  const aborted = Object.getOwnPropertyDescriptor(Signal.prototype, "aborted")!.get!;
  const reason = Object.getOwnPropertyDescriptor(Signal.prototype, "reason")!.get!;

  let variadic = false;
  try {
    // The old engine takes variadic signals, not an array. Probe with a real
    // signal: passing an array to it misreads the array's internal slots.
    // Correct implementations reject this non-sequence without touching it.
    const probe = Reflect.apply(nativeAny, Signal, [new Controller().signal]);
    if (Reflect.apply(aborted, probe, []) !== false) {
      return;
    }
    variadic = true;
  } catch (error) {
    if (
      !(error instanceof TypeError) ||
      ("code" in error && error.code === "ERR_INVALID_ARG_TYPE")
    ) {
      return;
    }
  }

  const nativeAbort = Signal.abort;
  const nativeControllerAbort = Controller.prototype.abort;
  const methods = {
    any(signals: AbortSignal[]): AbortSignal {
      if (!Array.isArray(signals)) {
        throw invalidArgType("signals", "Array", signals);
      }
      // Validate every input before native code accesses its reserved slots.
      const inputs = Array.from(signals);
      for (let index = 0; index < inputs.length; index++) {
        try {
          Reflect.apply(aborted, inputs[index], []);
        } catch {
          throw invalidArgType(`signals[${index}]`, "AbortSignal", inputs[index]);
        }
      }
      if (!variadic) {
        return Reflect.apply(nativeAny, Signal, [inputs]);
      }
      return inputs.length ? Reflect.apply(nativeAny, Signal, inputs) : new Controller().signal;
    },
    abort(value?: unknown): AbortSignal {
      // The legacy native method requires an argument, even when undefined.
      return Reflect.apply(nativeAbort, Signal, [value]);
    },
    throwIfAborted(this: AbortSignal): void {
      if (Reflect.apply(aborted, this, [])) {
        // The legacy native method sets an exception but reports success.
        throw Reflect.apply(reason, this, []);
      }
    },
  };
  const controllerMethods = {
    abort(this: AbortController, value?: unknown): void {
      if (value === undefined) {
        // Generate the native default reason once, then pass it explicitly so
        // the source and all dependent signals receive the exact same object.
        const defaults = new Controller();
        Reflect.apply(nativeControllerAbort, defaults, []);
        value = Reflect.apply(reason, defaults.signal, []);
      }
      Reflect.apply(nativeControllerAbort, this, [value]);
    },
  };
  Object.defineProperty(Signal, "any", {
    ...Object.getOwnPropertyDescriptor(Signal, "any"),
    value: methods.any,
  });
  if (!variadic) {
    return;
  }

  // Only the legacy variadic implementation needs the other abort fixes.
  Object.defineProperty(Signal, "abort", {
    ...Object.getOwnPropertyDescriptor(Signal, "abort"),
    value: methods.abort,
  });
  Object.defineProperty(Signal.prototype, "throwIfAborted", {
    ...Object.getOwnPropertyDescriptor(Signal.prototype, "throwIfAborted"),
    value: methods.throwIfAborted,
  });
  Object.defineProperty(Controller.prototype, "abort", {
    ...Object.getOwnPropertyDescriptor(Controller.prototype, "abort"),
    value: controllerMethods.abort,
  });
}

installAbortCompatibility();

export { AbortController, AbortSignal } from "./abort-fallback.js";
