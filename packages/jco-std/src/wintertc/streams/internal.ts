/**
 * Shared helpers for the Streams Standard implementation: promises with observable state, the
 * queue-with-sizes, high-water-mark extraction, array-buffer helpers and the construction guard
 * for interfaces the spec doesn't let users construct.
 */
import { Deferred } from "../internal/deferred.js";

/**
 * A promise whose settlement is tracked, as the spec's promise variables need ("if
 * writer.[[closedPromise]] is pending").
 */
export class StreamPromise<T> {
  readonly promise: Promise<T>;
  private readonly deferred: Deferred<T>;
  private settled: boolean = false;

  constructor() {
    this.deferred = new Deferred<T>();
    this.promise = this.deferred.promise;
  }

  /** Whether the promise is still pending. */
  get pending(): boolean {
    return !this.settled;
  }

  /**
   * Fulfil the promise, unless already settled.
   *
   * @param value - The fulfilment value.
   */
  resolve(value: T): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.deferred.resolve(value);
  }

  /**
   * Reject the promise, unless already settled.
   *
   * @param reason - The rejection reason.
   */
  reject(reason: unknown): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.deferred.reject(reason);
  }

  /** Mark the promise as handled, so its rejection isn't reported as unhandled. */
  markHandled(): void {
    markHandled(this.promise);
  }
}

/**
 * A promise already fulfilled with `value`.
 *
 * @param value - The fulfilment value.
 * @returns The settled promise holder.
 */
export function resolvedStreamPromise<T>(value: T): StreamPromise<T> {
  const result = new StreamPromise<T>();
  result.resolve(value);
  return result;
}

/**
 * A promise already rejected with `reason`, marked as handled.
 *
 * @param reason - The rejection reason.
 * @returns The settled promise holder.
 */
export function rejectedStreamPromise<T>(reason: unknown): StreamPromise<T> {
  const result = new StreamPromise<T>();
  result.reject(reason);
  result.markHandled();
  return result;
}

/**
 * A promise fulfilled with undefined.
 *
 * @returns The promise.
 */
export function resolvedVoid(): Promise<void> {
  return Promise.resolve();
}

/**
 * A promise rejected with `reason`.
 *
 * @param reason - The rejection reason.
 * @returns The promise.
 */
export function rejectedPromise<T>(reason: unknown): Promise<T> {
  return Promise.reject<T>(reason);
}

/**
 * Attach a no-op rejection handler, so a rejection isn't reported as unhandled.
 *
 * @param promise - The promise.
 */
export function markHandled<T>(promise: Promise<T>): void {
  promise.then(undefined, ignoreRejection);
}

/** A rejection handler that does nothing. */
function ignoreRejection(): void {}

/**
 * Turn the result of a user callback into a promise ("a promise resolved with" the result). For a
 * promise or other thenable, `then` is read now and called in a later microtask, as resolving a new
 * promise with it would (so settlement takes the same number of ticks as in the reference
 * implementation); any other value counts as `undefined`.
 *
 * @param result - What the callback returned.
 * @returns A promise for its completion.
 */
export function promiseFromResult(result: unknown): Promise<void> {
  if (
    result === undefined ||
    result === null ||
    (typeof result !== "object" && typeof result !== "function")
  ) {
    return Promise.resolve();
  }
  let then: unknown;
  try {
    then = (result as PromiseLike<unknown>).then;
  } catch (e) {
    return Promise.reject(e);
  }
  if (typeof then !== "function") {
    return Promise.resolve();
  }
  const thenable = result as PromiseLike<unknown>;
  const thenMethod = then as PromiseLike<unknown>["then"];
  const deferred = new Deferred<void>();
  queueMicrotaskSteps((): void => {
    try {
      thenMethod.call(
        thenable,
        (): void => deferred.resolve(undefined),
        (e: unknown): void => deferred.reject(e),
      );
    } catch (e) {
      deferred.reject(e);
    }
  });
  return deferred.promise;
}

/**
 * Run `steps` in a later microtask.
 *
 * @param steps - The steps.
 */
export function queueMicrotaskSteps(steps: () => void): void {
  Promise.resolve().then(steps);
}

/** One entry in a queue-with-sizes. */
export class ValueWithSize<T> {
  readonly value: T;
  readonly size: number;
  /** Writable streams queue a close sentinel alongside chunks. */
  readonly isClose: boolean;

  constructor(value: T, size: number, isClose: boolean) {
    this.value = value;
    this.size = size;
    this.isClose = isClose;
  }
}

/** A FIFO queue with amortised O(1) shift. */
export class SimpleQueue<T> {
  private items: T[] = [];
  private head: number = 0;

  constructor() {}

  /** The number of queued items. */
  get length(): number {
    return this.items.length - this.head;
  }

  /**
   * Append an item.
   *
   * @param item - The item.
   */
  push(item: T): void {
    this.items.push(item);
  }

  /**
   * Remove and return the first item. The queue must not be empty.
   *
   * @returns The first item.
   */
  shift(): T {
    const item = this.items[this.head] as T;
    this.head++;
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  /**
   * The first item. The queue must not be empty.
   *
   * @returns The first item.
   */
  peek(): T {
    return this.items[this.head] as T;
  }

  /**
   * The item at `index` from the front. The index must be in range.
   *
   * @param index - Position from the front.
   * @returns The item.
   */
  at(index: number): T {
    return this.items[this.head + index] as T;
  }

  /**
   * Remove every item and return them in order.
   *
   * @returns The removed items.
   */
  drain(): T[] {
    const result = this.items.slice(this.head);
    this.items = [];
    this.head = 0;
    return result;
  }

  /**
   * Keep only the first item.
   */
  truncateToFirst(): void {
    const first = this.items[this.head] as T;
    this.items = [first];
    this.head = 0;
  }
}

/**
 * The spec's IsNonNegativeNumber.
 *
 * @param value - The value.
 * @returns Whether it is a non-negative, non-NaN number.
 */
export function isNonNegativeNumber(value: number): boolean {
  if (typeof value !== "number") {
    return false;
  }
  if (Number.isNaN(value)) {
    return false;
  }
  return value >= 0;
}

/**
 * Convert a high-water mark (WebIDL `unrestricted double`) and validate it.
 *
 * @param highWaterMark - The strategy's value, possibly undefined.
 * @param defaultHWM - The default for this kind of stream.
 * @returns The high-water mark.
 */
export function extractHighWaterMark(
  highWaterMark: number | undefined,
  defaultHWM: number,
): number {
  if (highWaterMark === undefined) {
    return defaultHWM;
  }
  const value = Number(highWaterMark);
  if (Number.isNaN(value) || value < 0) {
    throw new RangeError("Invalid highWaterMark");
  }
  return value;
}

/**
 * WebIDL `[EnforceRange] unsigned long long` conversion.
 *
 * @param value - The value.
 * @param context - What is being converted, for the message.
 * @returns The integer.
 */
export function enforceRangeUnsignedLongLong(value: number, context: string): number {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new TypeError(`${context} is not a finite number`);
  }
  const integer = Math.trunc(number);
  if (integer < 0 || integer > Number.MAX_SAFE_INTEGER) {
    throw new TypeError(`${context} is outside the accepted range`);
  }
  return integer === 0 ? 0 : integer;
}

// Construction guard: interfaces without a constructor in the spec throw "Illegal constructor"
// unless these modules are creating them.
let internalConstructionDepth = 0;

/**
 * Run `create` with internal construction allowed.
 *
 * @param create - Creates the object.
 * @returns The created object.
 */
export function constructInternally<T>(create: () => T): T {
  internalConstructionDepth++;
  try {
    return create();
  } finally {
    internalConstructionDepth--;
  }
}

/**
 * Throw unless these modules are constructing an object via `constructInternally`.
 */
export function assertInternalConstruction(): void {
  if (internalConstructionDepth === 0) {
    throw new TypeError("Illegal constructor");
  }
}

/**
 * Whether internal construction is in progress.
 *
 * @returns True inside `constructInternally`.
 */
export function isInternalConstruction(): boolean {
  return internalConstructionDepth > 0;
}

/**
 * The spec's IsDetachedBuffer. ES2022 has no `detached` accessor, but constructing a view over a
 * detached buffer throws.
 *
 * @param buffer - The buffer.
 * @returns Whether it looks detached.
 */
export function isDetachedBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength !== 0) {
    return false;
  }
  // A view can't be created over a detached buffer; over an empty one it can.
  try {
    new Uint8Array(buffer, 0, 0);
    return false;
  } catch {
    return true;
  }
}

/**
 * The spec's TransferArrayBuffer: a new buffer with `buffer`'s contents, which is left detached
 * (ECMAScript `ArrayBuffer.prototype.transfer`).
 *
 * @param buffer - The buffer to transfer.
 * @returns The transferred buffer.
 * @throws `TypeError` if `buffer` is already detached or can't be detached.
 */
export function transferArrayBuffer(buffer: ArrayBuffer): ArrayBuffer {
  if (isDetachedBuffer(buffer)) {
    throw new TypeError("Cannot transfer a detached ArrayBuffer");
  }
  return buffer.transfer();
}

/**
 * Copy `length` bytes between buffers (the spec's CopyDataBlockBytes).
 *
 * @param dest - Destination buffer.
 * @param destOffset - Destination offset.
 * @param source - Source buffer.
 * @param sourceOffset - Source offset.
 * @param length - Number of bytes.
 */
export function copyDataBlockBytes(
  dest: ArrayBuffer,
  destOffset: number,
  source: ArrayBuffer,
  sourceOffset: number,
  length: number,
): void {
  new Uint8Array(dest, destOffset, length).set(new Uint8Array(source, sourceOffset, length));
}

/**
 * A new buffer holding a copy of part of `buffer` (the spec's CloneArrayBuffer).
 *
 * @param buffer - Source buffer.
 * @param offset - Start offset.
 * @param length - Number of bytes.
 * @returns The copy.
 */
export function cloneArrayBuffer(buffer: ArrayBuffer, offset: number, length: number): ArrayBuffer {
  return buffer.slice(offset, offset + length);
}

/** The constructor a view was created with, recorded so a same-typed view can be made later. */
export type ViewKind =
  | "DataView"
  | "Int8Array"
  | "Uint8Array"
  | "Uint8ClampedArray"
  | "Int16Array"
  | "Uint16Array"
  | "Int32Array"
  | "Uint32Array"
  | "Float32Array"
  | "Float64Array"
  | "BigInt64Array"
  | "BigUint64Array";

/**
 * The kind of view `view` is.
 *
 * @param view - A typed array or `DataView`.
 * @returns Its kind.
 */
export function viewKindOf(view: ArrayBufferView): ViewKind {
  if (view instanceof Uint8Array) {
    return "Uint8Array";
  }
  if (view instanceof DataView) {
    return "DataView";
  }
  if (view instanceof Int8Array) {
    return "Int8Array";
  }
  if (view instanceof Uint8ClampedArray) {
    return "Uint8ClampedArray";
  }
  if (view instanceof Int16Array) {
    return "Int16Array";
  }
  if (view instanceof Uint16Array) {
    return "Uint16Array";
  }
  if (view instanceof Int32Array) {
    return "Int32Array";
  }
  if (view instanceof Uint32Array) {
    return "Uint32Array";
  }
  if (view instanceof Float32Array) {
    return "Float32Array";
  }
  if (view instanceof Float64Array) {
    return "Float64Array";
  }
  if (view instanceof BigInt64Array) {
    return "BigInt64Array";
  }
  if (view instanceof BigUint64Array) {
    return "BigUint64Array";
  }
  throw new TypeError("Unsupported ArrayBufferView type");
}

/**
 * Bytes per element for a view kind (1 for `DataView`).
 *
 * @param kind - The view kind.
 * @returns The element size.
 */
export function elementSizeOf(kind: ViewKind): number {
  switch (kind) {
    case "Int16Array":
    case "Uint16Array":
      return 2;
    case "Int32Array":
    case "Uint32Array":
    case "Float32Array":
      return 4;
    case "Float64Array":
    case "BigInt64Array":
    case "BigUint64Array":
      return 8;
    default:
      return 1;
  }
}

/**
 * Whether `view` is a typed array (has the spec's [[TypedArrayName]]), as opposed to a `DataView`.
 *
 * @param view - The view.
 * @returns True for typed arrays.
 */
export function isTypedArray(view: ArrayBufferView): boolean {
  return !(view instanceof DataView);
}

/**
 * Element count of a view (`length` for typed arrays, `byteLength` for `DataView`).
 *
 * @param view - The view.
 * @returns The element count.
 */
export function viewElementCount(view: ArrayBufferView): number {
  return view.byteLength / elementSizeOf(viewKindOf(view));
}

/**
 * Construct a view of `kind` over `buffer`.
 *
 * @param kind - The view kind.
 * @param buffer - The buffer.
 * @param byteOffset - Byte offset.
 * @param length - Element count (bytes for `DataView`).
 * @returns The view.
 */
export function constructView(
  kind: ViewKind,
  buffer: ArrayBuffer,
  byteOffset: number,
  length: number,
): ArrayBufferView {
  switch (kind) {
    case "DataView":
      return new DataView(buffer, byteOffset, length);
    case "Int8Array":
      return new Int8Array(buffer, byteOffset, length);
    case "Uint8Array":
      return new Uint8Array(buffer, byteOffset, length);
    case "Uint8ClampedArray":
      return new Uint8ClampedArray(buffer, byteOffset, length);
    case "Int16Array":
      return new Int16Array(buffer, byteOffset, length);
    case "Uint16Array":
      return new Uint16Array(buffer, byteOffset, length);
    case "Int32Array":
      return new Int32Array(buffer, byteOffset, length);
    case "Uint32Array":
      return new Uint32Array(buffer, byteOffset, length);
    case "Float32Array":
      return new Float32Array(buffer, byteOffset, length);
    case "Float64Array":
      return new Float64Array(buffer, byteOffset, length);
    case "BigInt64Array":
      return new BigInt64Array(buffer, byteOffset, length);
    case "BigUint64Array":
      return new BigUint64Array(buffer, byteOffset, length);
  }
}

/**
 * The underlying buffer of a view. Not checked with `instanceof`, which fails for buffers from
 * another realm (such as one an engine's `structuredClone` returns).
 *
 * @param view - The view.
 * @returns Its buffer.
 */
export function viewBuffer(view: ArrayBufferView): ArrayBuffer {
  return view.buffer as ArrayBuffer;
}
