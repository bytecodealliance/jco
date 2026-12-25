/**
 * Helpers for the places where componentize-qjs differs from the WASI types `jco guest-types`
 * generates (`../generated/types/`).
 *
 * The modules that call WASI are typed against the generated types. Each helper below converts
 * between those types and what the componentize-qjs runtime actually passes, only when running
 * under componentize-qjs (which installs `globalThis.__cqjs`); elsewhere it does what the generated
 * types describe, so any toolchain that follows them works unchanged.
 *
 * Where componentize-qjs differs (componentize-qjs 0.5):
 *
 * - Futures are not thenable: the value comes from `future.read()`, and `future.drop()` releases the
 *   handle. The types say `PromiseLike<T>`.
 * - A future passed to an import must be created by the runtime, with `wit.Future(type)`, where
 *   `type` is a constant named after the WIT type. The types accept any `PromiseLike<T>`.
 * - A `stream<u8>` readable end yields `Uint8Array` chunks (and has `drop()`), and a `stream<u8>`
 *   argument takes an iterable or async iterable of `Uint8Array` chunks. The types say
 *   `AsyncIterable<number>`, one byte per item.
 * - An async import call returns a promise with a `cancel()` method that cancels the call. A call
 *   that finished without blocking returns a settled promise without `cancel()`.
 *
 * Streams are never created with `wit.Stream(…)`: a world can have several `stream<u8>` types
 * (`U8`, `U8_2`, … — for example one for `wasi:cli` and one for `wasi:http`), and passing a stream
 * of the wrong one to a function traps ("stream cannot be transferred"). Passing an async iterable
 * instead lets the runtime pick the parameter's type.
 *
 * Streams and futures can only be created and used inside an export call (task).
 */

/** A WIT future, as the generated types describe it. */
export type WitFuture<T> = PromiseLike<T> & { [Symbol.dispose]?(): void };

/** The readable end of a future under componentize-qjs. */
interface QjsFutureReadable<T> {
  read(): Promise<T>;
  drop(): void;
}

/**
 * Whether a value has a method with this name.
 *
 * @param value - The value.
 * @param name - The method name.
 * @returns Whether `value[name]` is a function.
 */
function hasMethod(value: unknown, name: string): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, name) === "function"
  );
}

/**
 * Whether a future is componentize-qjs's readable end (`read()` and `drop()`).
 *
 * @param value - The future.
 * @returns Whether it has the componentize-qjs methods.
 */
function isQjsFutureReadable<T>(value: unknown): value is QjsFutureReadable<T> {
  return hasMethod(value, "read") && hasMethod(value, "drop");
}

/**
 * Whether this code runs under componentize-qjs.
 *
 * @returns `true` when the componentize-qjs runtime is present.
 */
export function isComponentizeQjs(): boolean {
  return "__cqjs" in globalThis;
}

/**
 * Read a future's value.
 *
 * @param future - A future returned by an import, or passed to an export.
 * @returns Its value.
 */
export function readFuture<T>(future: WitFuture<T>): Promise<T> {
  if (isComponentizeQjs() && isQjsFutureReadable<T>(future)) {
    return future.read();
  }
  return Promise.resolve(future);
}

/**
 * Turn byte chunks into a `stream<u8>` argument.
 *
 * @param chunks - The bytes, in chunks.
 * @returns The argument to pass.
 */
export function toByteStream(chunks: AsyncIterable<Uint8Array>): AsyncIterable<number> {
  if (isComponentizeQjs()) {
    return chunks as unknown as AsyncIterable<number>;
  }
  return (async function* (): AsyncGenerator<number, void, undefined> {
    for await (const chunk of chunks) {
      yield* chunk;
    }
  })();
}

/**
 * Cancel a pending async import call. Without componentize-qjs's `cancel()`, this does nothing
 * and the call runs to completion.
 *
 * @param call - The promise the import returned.
 */
export function cancelCall(call: PromiseLike<unknown>): void {
  const cancel: unknown = Reflect.get(call, "cancel");
  if (typeof cancel === "function") {
    cancel.call(call);
  }
}

/** How many times `callUntilBlocked` makes a call, so a host that never blocks can't hang it. */
const MAX_CALL_ATTEMPTS = 10;

/**
 * Make an async import call that the component has to yield to the host for, repeating it while it
 * finishes without blocking.
 *
 * Under componentize-qjs, a call that finishes without blocking returns a settled promise, so code
 * waiting on it runs among the promise jobs already queued. A call that blocks settles from a host
 * event, which arrives only once every queued promise job has run.
 *
 * @param call - Makes the call.
 * @returns The first call that blocked, or the last one made if none did.
 */
export function callUntilBlocked<T>(call: () => Promise<T>): Promise<T> {
  let result = call();
  if (isComponentizeQjs()) {
    for (let i = 1; i < MAX_CALL_ATTEMPTS && !hasMethod(result, "cancel"); i++) {
      result = call();
    }
  }
  return result;
}
