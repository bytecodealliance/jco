/**
 * Readable streams (Streams § 4): `ReadableStream`, its readers, controllers, BYOB request and async
 * iterator, including readable byte streams, `tee()` and `ReadableStream.from()`.
 *
 * Spec deviations:
 * - Array buffers are transferred (detached) with the engine's `structuredClone` when it has one
 *   (componentize-qjs has none); otherwise chunks and BYOB views keep sharing the caller's buffer.
 * - Brand checks test `instanceof` plus an own internal field, not a true internal slot.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 * - `[Symbol.asyncIterator]` is a separate function from `values()` (with the same behaviour),
 *   since module scope can't reassign prototype properties.
 * - Constructor and method `length`s follow the TypeScript parameter lists rather than WebIDL.
 * - Not implemented: the tentative `type: "owning"` streams and `enqueue(chunk, { transfer })`.
 */
import type { AbortSignal } from "../abort.js";
import {
  StreamPromise,
  SimpleQueue,
  ValueWithSize,
  assertInternalConstruction,
  cloneArrayBuffer,
  constructInternally,
  constructView,
  copyDataBlockBytes,
  elementSizeOf,
  enforceRangeUnsignedLongLong,
  extractHighWaterMark,
  isDetachedBuffer,
  isInternalConstruction,
  isNonNegativeNumber,
  isTypedArray,
  markHandled,
  promiseFromResult,
  queueMicrotaskSteps,
  rejectedPromise,
  rejectedStreamPromise,
  resolvedStreamPromise,
  resolvedVoid,
  transferArrayBuffer,
  viewBuffer,
  viewElementCount,
  viewKindOf,
} from "./internal.js";
import type { ViewKind } from "./internal.js";
import { convertQueuingStrategy, extractSizeAlgorithm } from "./queuing-strategy.js";
import type { QueuingStrategy } from "./queuing-strategy.js";
import { readableStreamPipeTo } from "./pipe.js";
import { WritableStream, isWritableStream, isWritableStreamLocked } from "./writable.js";

// ---------------------------------------------------------------------------------------------
// Dictionaries
// ---------------------------------------------------------------------------------------------

/** The `ReadableStreamType` enum. */
export type ReadableStreamType = "bytes";

/** The `ReadableStreamReaderMode` enum. */
export type ReadableStreamReaderMode = "byob";

/** A read result that carries a chunk. */
export interface ReadableStreamReadValueResult<T> {
  done: false;
  value: T;
}

/** A read result for the end of the stream (`value` is an empty view for BYOB reads). */
export interface ReadableStreamReadDoneResult<T> {
  done: true;
  value: T | undefined;
}

/** The `ReadableStreamReadResult` dictionary: a chunk, or `done` once the stream is closed. */
export type ReadableStreamReadResult<T> =
  | ReadableStreamReadValueResult<T>
  | ReadableStreamReadDoneResult<T>;

/** The `ReadableStreamGetReaderOptions` dictionary. */
export interface ReadableStreamGetReaderOptions {
  mode?: ReadableStreamReaderMode;
}

/** `ReadableStreamGetReaderOptions` that select a BYOB reader. */
export interface ReadableStreamBYOBReaderOptions {
  mode: "byob";
}

/** The `ReadableStreamBYOBReaderReadOptions` dictionary. */
export interface ReadableStreamBYOBReaderReadOptions {
  min?: number;
}

/** The `ReadableStreamIteratorOptions` dictionary. */
export interface ReadableStreamIteratorOptions {
  preventCancel?: boolean;
}

/** The `StreamPipeOptions` dictionary. */
export interface StreamPipeOptions {
  preventAbort?: boolean;
  preventCancel?: boolean;
  preventClose?: boolean;
  signal?: AbortSignal;
}

/** The `ReadableWritablePair` dictionary: a writable and readable side, such as a `TransformStream`. */
export interface ReadableWritablePair<T, W> {
  readable: ReadableStream<T>;
  writable: WritableStream<W>;
}

/**
 * The `UnderlyingSource` dictionary. Each callback is called with the dictionary object as `this`.
 */
export interface UnderlyingSource<R = unknown> {
  /** For byte streams: the size of buffers to allocate for default readers. */
  autoAllocateChunkSize?: number;

  /**
   * Called when the consumer cancels the stream.
   *
   * @param reason - The cancellation reason.
   */
  cancel?(reason?: unknown): void | PromiseLike<void>;

  /**
   * Called when the stream wants more data.
   *
   * @param controller - The stream's controller.
   */
  pull?(controller: ReadableStreamController<R>): void | PromiseLike<void>;

  /**
   * Called once, when the stream is created.
   *
   * @param controller - The stream's controller.
   */
  start?(controller: ReadableStreamController<R>): unknown;

  /** `"bytes"` for a readable byte stream. */
  type?: ReadableStreamType;
}

/** An `UnderlyingSource` for a default (non-byte) stream. */
export interface UnderlyingDefaultSource<R = unknown> {
  /**
   * Called when the consumer cancels the stream.
   *
   * @param reason - The cancellation reason.
   */
  cancel?(reason?: unknown): void | PromiseLike<void>;

  /**
   * Called when the stream wants more data.
   *
   * @param controller - The stream's controller.
   */
  pull?(controller: ReadableStreamDefaultController<R>): void | PromiseLike<void>;

  /**
   * Called once, when the stream is created.
   *
   * @param controller - The stream's controller.
   */
  start?(controller: ReadableStreamDefaultController<R>): unknown;

  /** Absent for a default stream. */
  type?: undefined;
}

/** An `UnderlyingSource` for a readable byte stream. */
export interface UnderlyingByteSource {
  /** The size of buffers to allocate for default readers. */
  autoAllocateChunkSize?: number;

  /**
   * Called when the consumer cancels the stream.
   *
   * @param reason - The cancellation reason.
   */
  cancel?(reason?: unknown): void | PromiseLike<void>;

  /**
   * Called when the stream wants more data.
   *
   * @param controller - The stream's controller.
   */
  pull?(controller: ReadableByteStreamController): void | PromiseLike<void>;

  /**
   * Called once, when the stream is created.
   *
   * @param controller - The stream's controller.
   */
  start?(controller: ReadableByteStreamController): unknown;

  /** `"bytes"`: this is a byte stream. */
  type: "bytes";
}

/** The spec's `ReadableStreamController` typedef: either kind of controller. */
export type ReadableStreamController<R> =
  | ReadableStreamDefaultController<R>
  | ReadableByteStreamController;

/** The spec's `ReadableStreamReader` typedef: either kind of reader. */
export type ReadableStreamReader<R> = ReadableStreamDefaultReader<R> | ReadableStreamBYOBReader;

/** The async iterator returned by `values()` and `[Symbol.asyncIterator]()`. */
export interface ReadableStreamAsyncIterator<R> extends AsyncIterator<R, unknown, unknown> {
  /**
   * The next chunk, or `done` once the stream is closed.
   *
   * @returns The iteration result.
   */
  next(): Promise<IteratorResult<R, unknown>>;

  /**
   * Stop iterating: cancel the stream (unless `preventCancel` was set) and release the lock.
   *
   * @param value - The cancellation reason, also returned as the result's value.
   * @returns The iteration result.
   */
  return(value?: unknown): Promise<IteratorResult<R, unknown>>;

  /**
   * The iterator itself (from `%AsyncIteratorPrototype%`).
   *
   * @returns This iterator.
   */
  [Symbol.asyncIterator](): ReadableStreamAsyncIterator<R>;
}

// ---------------------------------------------------------------------------------------------
// Read requests (internal)
// ---------------------------------------------------------------------------------------------

/** The spec's read request: steps for a chunk, for close, and for error. */
export abstract class ReadRequest<R> {
  abstract chunkSteps(chunk: R): void;
  abstract closeSteps(): void;
  abstract errorSteps(e: unknown): void;
}

/** A read request built from three closures. */
export class CallbackReadRequest<R> extends ReadRequest<R> {
  private readonly onChunk: (chunk: R) => void;
  private readonly onClose: () => void;
  private readonly onError: (e: unknown) => void;

  constructor(onChunk: (chunk: R) => void, onClose: () => void, onError: (e: unknown) => void) {
    super();
    this.onChunk = onChunk;
    this.onClose = onClose;
    this.onError = onError;
  }

  /**
   * Deliver a chunk.
   *
   * @param chunk - The chunk.
   */
  chunkSteps(chunk: R): void {
    this.onChunk(chunk);
  }

  /** Deliver the end of the stream. */
  closeSteps(): void {
    this.onClose();
  }

  /**
   * Deliver an error.
   *
   * @param e - The error.
   */
  errorSteps(e: unknown): void {
    this.onError(e);
  }
}

/** The spec's read-into request, used by BYOB readers. */
export class ReadIntoRequest {
  private readonly onChunk: (chunk: ArrayBufferView) => void;
  private readonly onClose: (chunk: ArrayBufferView | undefined) => void;
  private readonly onError: (e: unknown) => void;

  constructor(
    onChunk: (chunk: ArrayBufferView) => void,
    onClose: (chunk: ArrayBufferView | undefined) => void,
    onError: (e: unknown) => void,
  ) {
    this.onChunk = onChunk;
    this.onClose = onClose;
    this.onError = onError;
  }

  /**
   * Deliver a filled view.
   *
   * @param chunk - The view.
   */
  chunkSteps(chunk: ArrayBufferView): void {
    this.onChunk(chunk);
  }

  /**
   * Deliver the end of the stream.
   *
   * @param chunk - An empty view of the caller's buffer, if any.
   */
  closeSteps(chunk: ArrayBufferView | undefined): void {
    this.onClose(chunk);
  }

  /**
   * Deliver an error.
   *
   * @param e - The error.
   */
  errorSteps(e: unknown): void {
    this.onError(e);
  }
}

// ---------------------------------------------------------------------------------------------
// ReadableStream
// ---------------------------------------------------------------------------------------------

/** The state of a readable stream. */
export type ReadableStreamState = "readable" | "closed" | "errored";

/** A readable stream of chunks of type `R`. */
export class ReadableStream<R = unknown> {
  /** @internal */
  _state: ReadableStreamState = "readable";
  /** @internal */
  _reader: ReadableStreamReader<R> | undefined = undefined;
  /** @internal */
  _controller: ReadableStreamController<R> | undefined = undefined;
  /** @internal */
  _storedError: unknown = undefined;
  /** @internal */
  _disturbed: boolean = false;

  /**
   * Create a readable byte stream.
   *
   * @param underlyingSource - The source of bytes.
   * @param strategy - The queuing strategy (a byte stream's has no `size`).
   */
  constructor(underlyingSource: UnderlyingByteSource, strategy?: QueuingStrategy<Uint8Array>);
  /**
   * Create a readable stream.
   *
   * @param underlyingSource - The source of chunks.
   * @param strategy - The queuing strategy.
   */
  constructor(underlyingSource: UnderlyingDefaultSource<R>, strategy?: QueuingStrategy<R>);
  /**
   * Create a readable stream.
   *
   * @param underlyingSource - The source of chunks.
   * @param strategy - The queuing strategy.
   */
  constructor(underlyingSource?: UnderlyingSource<R>, strategy?: QueuingStrategy<R>);
  /**
   * Create a readable stream.
   *
   * @param underlyingSource - The source of chunks.
   * @param strategy - The queuing strategy.
   */
  constructor(
    underlyingSource?: UnderlyingSource<R> | UnderlyingDefaultSource<R> | UnderlyingByteSource,
    strategy?: QueuingStrategy<R>,
  ) {
    if (isInternalConstruction()) {
      return;
    }
    if (
      underlyingSource !== undefined &&
      (underlyingSource === null ||
        (typeof underlyingSource !== "object" && typeof underlyingSource !== "function"))
    ) {
      throw new TypeError("underlyingSource must be an object");
    }
    // WebIDL converts the strategy argument first; the source's members are read in the body.
    const strategyDict = convertQueuingStrategy(strategy);
    const sourceDict = convertUnderlyingSource<R>(underlyingSource);

    if (sourceDict.type === "bytes") {
      if (strategyDict.size !== undefined) {
        throw new RangeError("The strategy for a byte stream cannot have a size function");
      }
      const highWaterMark = extractHighWaterMark(strategyDict.highWaterMark, 0);
      setUpReadableByteStreamControllerFromUnderlyingSource(
        asByteStream(this),
        sourceDict as UnderlyingSourceDict<Uint8Array>,
        highWaterMark,
      );
    } else {
      const highWaterMark = extractHighWaterMark(strategyDict.highWaterMark, 1);
      setUpReadableStreamDefaultControllerFromUnderlyingSource(
        this,
        sourceDict,
        highWaterMark,
        extractSizeAlgorithm(strategyDict),
      );
    }
  }

  /**
   * A stream that yields the values of an iterable or async iterable, then closes. Promises from a
   * sync iterable are awaited.
   *
   * @param asyncIterable - The iterable.
   * @returns The stream.
   */
  static from<R>(
    asyncIterable: AsyncIterable<R> | Iterable<R | PromiseLike<R>>,
  ): ReadableStream<R> {
    return readableStreamFromIterable<R>(asyncIterable);
  }

  /** Whether a reader is attached. */
  get locked(): boolean {
    if (!isReadableStream(this)) {
      throw new TypeError("Illegal invocation");
    }
    return isReadableStreamLocked(this);
  }

  /**
   * Cancel the stream.
   *
   * @param reason - The reason, passed to the source.
   * @returns A promise that settles when the source has handled it.
   */
  cancel(reason?: unknown): Promise<void> {
    if (!isReadableStream(this)) {
      return rejectedPromise(new TypeError("Illegal invocation"));
    }
    if (isReadableStreamLocked(this)) {
      return rejectedPromise(new TypeError("Cannot cancel a locked stream"));
    }
    return readableStreamCancel(this, reason);
  }

  /** Get a BYOB reader (byte streams only). */
  getReader(options: ReadableStreamBYOBReaderOptions): ReadableStreamBYOBReader;
  /** Get a default reader. */
  getReader(): ReadableStreamDefaultReader<R>;
  /** Get a reader of the given mode. */
  getReader(options?: ReadableStreamGetReaderOptions): ReadableStreamReader<R>;
  /**
   * Lock the stream to a new reader.
   *
   * @param options - `{ mode: "byob" }` for a BYOB reader.
   * @returns The reader.
   */
  getReader(options?: ReadableStreamGetReaderOptions): ReadableStreamReader<R> {
    if (
      options !== undefined &&
      options !== null &&
      typeof options !== "object" &&
      typeof options !== "function"
    ) {
      throw new TypeError("options must be an object");
    }
    if (!isReadableStream(this)) {
      throw new TypeError("Illegal invocation");
    }
    const mode =
      options === undefined || options === null || options.mode === undefined
        ? undefined
        : String(options.mode);
    if (mode === undefined) {
      return acquireReadableStreamDefaultReader(this);
    }
    if (mode !== "byob") {
      throw new TypeError(`Invalid reader mode: ${mode}`);
    }
    return acquireReadableStreamBYOBReader(asByteStream(this));
  }

  /**
   * Pipe through a transform, such as a `TransformStream`.
   *
   * @param transform - The writable side to pipe to and the readable side to return.
   * @param options - Pipe options.
   * @returns `transform.readable`.
   */
  pipeThrough<T>(
    transform: ReadableWritablePair<T, R>,
    options?: StreamPipeOptions,
  ): ReadableStream<T> {
    if (!isReadableStream(this)) {
      throw new TypeError("pipeThrough called on a non-ReadableStream");
    }
    if (transform === undefined || transform === null) {
      throw new TypeError("transform must be an object");
    }
    // WebIDL reads and checks dictionary members in lexicographic order.
    const readable = transform.readable;
    if (!isReadableStream(readable)) {
      throw new TypeError("transform.readable must be a ReadableStream");
    }
    const writable = transform.writable;
    if (!isWritableStream(writable)) {
      throw new TypeError("transform.writable must be a WritableStream");
    }
    const opts = normalizePipeOptions(options);
    if (isReadableStreamLocked(this)) {
      throw new TypeError("Cannot pipe a locked stream");
    }
    if (isWritableStreamLocked(writable)) {
      throw new TypeError("Cannot pipe to a locked stream");
    }
    const promise = readableStreamPipeTo(
      this,
      writable,
      opts.preventClose,
      opts.preventAbort,
      opts.preventCancel,
      opts.signal,
    );
    markHandled(promise);
    return readable;
  }

  /**
   * Pipe every chunk into `destination`.
   *
   * @param destination - The writable stream.
   * @param options - Pipe options.
   * @returns A promise that settles when piping ends.
   */
  pipeTo(destination: WritableStream<R>, options?: StreamPipeOptions): Promise<void> {
    if (!isReadableStream(this)) {
      return rejectedPromise(new TypeError("pipeTo called on a non-ReadableStream"));
    }
    if (!isWritableStream(destination)) {
      return rejectedPromise(new TypeError("destination must be a WritableStream"));
    }
    let opts: NormalizedPipeOptions;
    try {
      opts = normalizePipeOptions(options);
    } catch (e) {
      return rejectedPromise(e);
    }
    if (isReadableStreamLocked(this)) {
      return rejectedPromise(new TypeError("Cannot pipe a locked stream"));
    }
    if (isWritableStreamLocked(destination)) {
      return rejectedPromise(new TypeError("Cannot pipe to a locked stream"));
    }
    return readableStreamPipeTo(
      this,
      destination,
      opts.preventClose,
      opts.preventAbort,
      opts.preventCancel,
      opts.signal,
    );
  }

  /**
   * Split the stream into two branches that each see every chunk.
   *
   * @returns The two branches.
   */
  tee(): [ReadableStream<R>, ReadableStream<R>] {
    if (!isReadableStream(this)) {
      throw new TypeError("Illegal invocation");
    }
    return readableStreamTee(this);
  }

  /**
   * Iterate over the stream's chunks. The stream is locked while iterating.
   *
   * @param options - `preventCancel`: don't cancel the stream when iteration stops early.
   * @returns The async iterator.
   */
  values(options?: ReadableStreamIteratorOptions): ReadableStreamAsyncIterator<R> {
    if (!isReadableStream(this)) {
      throw new TypeError("Illegal invocation");
    }
    return createReadableStreamAsyncIterator(this, options);
  }

  /**
   * Iterate over the stream's chunks, as `values()` does.
   *
   * @param options - `preventCancel`: don't cancel the stream when iteration stops early.
   * @returns The async iterator.
   */
  [Symbol.asyncIterator](options?: ReadableStreamIteratorOptions): ReadableStreamAsyncIterator<R> {
    if (!isReadableStream(this)) {
      throw new TypeError("Illegal invocation");
    }
    return createReadableStreamAsyncIterator(this, options);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ReadableStream";
  }
}

/**
 * A stream viewed as a byte stream; used only when its source has `type: "bytes"`.
 *
 * @param stream - The stream.
 * @returns The same stream.
 */
function asByteStream<R>(stream: ReadableStream<R>): ReadableStream<Uint8Array> {
  return stream as ReadableStream<Uint8Array>;
}

/**
 * The brand check: whether `value` is a real `ReadableStream` (not just an object with its
 * prototype). Fields are own properties, so `Object.create(ReadableStream.prototype)` has none.
 *
 * @param value - The value.
 * @returns Whether it is a stream.
 */
export function isReadableStream<R>(value: ReadableStream<R>): boolean {
  return value instanceof ReadableStream && value._state !== undefined;
}

/** `StreamPipeOptions` after WebIDL conversion. */
class NormalizedPipeOptions {
  preventClose: boolean = false;
  preventAbort: boolean = false;
  preventCancel: boolean = false;
  signal: AbortSignal | undefined = undefined;

  constructor() {}
}

/**
 * Convert `StreamPipeOptions` as WebIDL would.
 *
 * @param options - The options.
 * @returns The converted options.
 */
function normalizePipeOptions(options: StreamPipeOptions | undefined): NormalizedPipeOptions {
  const result = new NormalizedPipeOptions();
  if (options === undefined || options === null) {
    return result;
  }
  result.preventAbort = Boolean(options.preventAbort);
  result.preventCancel = Boolean(options.preventCancel);
  result.preventClose = Boolean(options.preventClose);
  const signal = options.signal;
  if (signal !== undefined) {
    if (signal === null || typeof signal !== "object" || typeof signal.aborted !== "boolean") {
      throw new TypeError("signal must be an AbortSignal");
    }
    result.signal = signal;
  }
  return result;
}

/** A start algorithm that does nothing. */
function noStart(): void {}

/** A pull algorithm that does nothing. */
function noPull(): Promise<void> {
  return resolvedVoid();
}

/** A cancel algorithm that does nothing. */
function noCancel(): Promise<void> {
  return resolvedVoid();
}

/**
 * A size algorithm counting every chunk as 1.
 *
 * @returns 1.
 */
function sizeOne(): number {
  return 1;
}

/** An `UnderlyingSource` dictionary after WebIDL conversion: members read once, callbacks bound. */
class UnderlyingSourceDict<R> {
  autoAllocateChunkSize: number | undefined = undefined;
  cancel: ((reason?: unknown) => unknown) | undefined = undefined;
  pull: ((controller: ReadableStreamController<R>) => unknown) | undefined = undefined;
  start: ((controller: ReadableStreamController<R>) => unknown) | undefined = undefined;
  type: ReadableStreamType | undefined = undefined;

  constructor() {}
}

/**
 * Convert an underlying source as WebIDL would, reading members in lexicographic order. The
 * callbacks are bound to `source`, the spec's callback `this` value.
 *
 * @param source - The source, if any.
 * @returns The converted dictionary.
 */
function convertUnderlyingSource<R>(
  source: UnderlyingSource<R> | UnderlyingDefaultSource<R> | UnderlyingByteSource | undefined,
): UnderlyingSourceDict<R> {
  const dict = new UnderlyingSourceDict<R>();
  if (source === undefined) {
    return dict;
  }
  const members: UnderlyingSource<R> = source;
  const autoAllocateChunkSize = members.autoAllocateChunkSize;
  if (autoAllocateChunkSize !== undefined) {
    dict.autoAllocateChunkSize = enforceRangeUnsignedLongLong(
      autoAllocateChunkSize,
      "autoAllocateChunkSize",
    );
  }
  const cancel = members.cancel;
  if (cancel !== undefined) {
    if (typeof cancel !== "function") {
      throw new TypeError("cancel must be a function");
    }
    dict.cancel = cancel.bind(source);
  }
  const pull = members.pull;
  if (pull !== undefined) {
    if (typeof pull !== "function") {
      throw new TypeError("pull must be a function");
    }
    dict.pull = pull.bind(source);
  }
  const start = members.start;
  if (start !== undefined) {
    if (typeof start !== "function") {
      throw new TypeError("start must be a function");
    }
    dict.start = start.bind(source);
  }
  const type = members.type;
  if (type !== undefined) {
    const typeString = String(type);
    if (typeString !== "bytes") {
      throw new TypeError(`Invalid underlying source type: ${typeString}`);
    }
    dict.type = typeString;
  }
  return dict;
}

/**
 * Wrap a source's cancel callback as a cancel algorithm.
 *
 * @param cancel - The bound callback, if any.
 * @returns The algorithm.
 */
function sourceCancelAlgorithm(
  cancel: ((reason?: unknown) => unknown) | undefined,
): (reason: unknown) => Promise<void> {
  if (cancel === undefined) {
    return noCancel;
  }
  return (reason: unknown): Promise<void> => {
    try {
      return promiseFromResult(cancel(reason));
    } catch (e) {
      return rejectedPromise(e);
    }
  };
}

/**
 * Wrap a source's pull callback as a pull algorithm.
 *
 * @param pull - The bound callback, if any.
 * @param controller - The controller to pass.
 * @returns The algorithm.
 */
function sourcePullAlgorithm<R>(
  pull: ((controller: ReadableStreamController<R>) => unknown) | undefined,
  controller: ReadableStreamController<R>,
): () => Promise<void> {
  if (pull === undefined) {
    return noPull;
  }
  return (): Promise<void> => {
    try {
      return promiseFromResult(pull(controller));
    } catch (e) {
      return rejectedPromise(e);
    }
  };
}

// ---------------------------------------------------------------------------------------------
// ReadableStream.from() and async iteration
// ---------------------------------------------------------------------------------------------

/** A function value that can be called with any `this` and arguments. */
type Callable = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Whether `value` is callable.
 *
 * @param value - The value.
 * @returns True for functions.
 */
function isCallable(value: unknown): value is Callable {
  return typeof value === "function";
}

/**
 * Whether `value` is an ECMAScript Object (not a primitive).
 *
 * @param value - The value.
 * @returns True for objects and functions.
 */
function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * ECMAScript's GetMethod: read `value[key]`, treating null and undefined as absent.
 *
 * @param value - The value (primitives are boxed for the lookup).
 * @param key - The property key.
 * @returns The method, or undefined if absent.
 * @throws TypeError if `value` is null or undefined, or the property is not callable.
 */
function getMethod(value: unknown, key: PropertyKey): Callable | undefined {
  if (value === undefined || value === null) {
    throw new TypeError("Cannot read properties of null or undefined");
  }
  const method: unknown = (value as Record<PropertyKey, unknown>)[key];
  if (method === undefined || method === null) {
    return undefined;
  }
  if (!isCallable(method)) {
    throw new TypeError(`${String(key)} is not a function`);
  }
  return method;
}

/** ECMAScript's Iterator Record. */
class IteratorRecord {
  readonly iterator: object;
  readonly nextMethod: unknown;

  constructor(iterator: object, nextMethod: unknown) {
    this.iterator = iterator;
    this.nextMethod = nextMethod;
  }
}

/**
 * ECMAScript's GetIteratorFromMethod.
 *
 * @param value - The iterable.
 * @param method - Its `@@iterator` or `@@asyncIterator` method.
 * @returns The iterator record.
 */
function getIteratorFromMethod(value: unknown, method: Callable): IteratorRecord {
  const iterator = method.call(value);
  if (!isObject(iterator)) {
    throw new TypeError("The iterator is not an object");
  }
  const nextMethod: unknown = (iterator as Record<PropertyKey, unknown>)["next"];
  return new IteratorRecord(iterator, nextMethod);
}

/**
 * ECMAScript's IteratorNext: call the iterator's `next` method.
 *
 * @param record - The iterator record.
 * @returns The iterator result object.
 */
function iteratorNext(record: IteratorRecord): object {
  const nextMethod = record.nextMethod;
  if (!isCallable(nextMethod)) {
    throw new TypeError("The iterator's next is not a function");
  }
  const result = nextMethod.call(record.iterator);
  if (!isObject(result)) {
    throw new TypeError("The iterator result is not an object");
  }
  return result;
}

/**
 * ECMAScript's IteratorComplete.
 *
 * @param result - An iterator result object.
 * @returns Its `done`, as a boolean.
 */
function iteratorComplete(result: object): boolean {
  return Boolean((result as Record<PropertyKey, unknown>)["done"]);
}

/**
 * ECMAScript's IteratorValue.
 *
 * @param result - An iterator result object.
 * @returns Its `value`.
 */
function iteratorValue(result: object): unknown {
  return (result as Record<PropertyKey, unknown>)["value"];
}

/**
 * ECMAScript's IteratorClose for a throw completion: call `return` if there is one, ignoring what
 * it does, so that the original error is the one thrown.
 *
 * @param record - The iterator record.
 */
function iteratorCloseAfterThrow(record: IteratorRecord): void {
  try {
    const returnMethod = getMethod(record.iterator, "return");
    if (returnMethod !== undefined) {
      returnMethod.call(record.iterator);
    }
  } catch {
    // The original throw completion wins.
  }
}

/**
 * ECMAScript's AsyncFromSyncIteratorContinuation: await the value of a sync iterator result.
 *
 * @param result - The sync iterator result object.
 * @param syncRecord - The sync iterator record.
 * @param closeOnRejection - Whether to close the sync iterator if the value rejects.
 * @returns A promise for an iterator result object.
 */
function asyncFromSyncIteratorContinuation(
  result: object,
  syncRecord: IteratorRecord,
  closeOnRejection: boolean,
): Promise<IteratorResult<unknown, unknown>> {
  let done: boolean;
  let valueWrapper: Promise<unknown>;
  try {
    done = iteratorComplete(result);
    const value = iteratorValue(result);
    try {
      valueWrapper = Promise.resolve(value);
    } catch (e) {
      if (!done && closeOnRejection) {
        iteratorCloseAfterThrow(syncRecord);
      }
      throw e;
    }
  } catch (e) {
    return Promise.reject(e);
  }
  const onFulfilled = (v: unknown): IteratorResult<unknown, unknown> => ({ value: v, done });
  if (done || !closeOnRejection) {
    return valueWrapper.then(onFulfilled);
  }
  return valueWrapper.then(onFulfilled, (error: unknown): never => {
    iteratorCloseAfterThrow(syncRecord);
    throw error;
  });
}

/** ECMAScript's %AsyncFromSyncIteratorPrototype%: a sync iterator seen as an async one. */
class AsyncFromSyncIterator {
  private readonly syncRecord: IteratorRecord;

  constructor(syncRecord: IteratorRecord) {
    this.syncRecord = syncRecord;
  }

  /**
   * The next result, with its value awaited.
   *
   * @returns A promise for an iterator result object.
   */
  next(): Promise<IteratorResult<unknown, unknown>> {
    let result: object;
    try {
      result = iteratorNext(this.syncRecord);
    } catch (e) {
      return Promise.reject(e);
    }
    return asyncFromSyncIteratorContinuation(result, this.syncRecord, true);
  }

  /**
   * Close the sync iterator.
   *
   * @param value - Passed to the sync iterator's `return`.
   * @returns A promise for an iterator result object.
   */
  return(value: unknown): Promise<IteratorResult<unknown, unknown>> {
    const syncIterator = this.syncRecord.iterator;
    let result: unknown;
    try {
      const returnMethod = getMethod(syncIterator, "return");
      if (returnMethod === undefined) {
        return Promise.resolve({ value, done: true });
      }
      result = returnMethod.call(syncIterator, value);
    } catch (e) {
      return Promise.reject(e);
    }
    if (!isObject(result)) {
      return Promise.reject(new TypeError("The iterator result is not an object"));
    }
    return asyncFromSyncIteratorContinuation(result, this.syncRecord, false);
  }
}

/**
 * ECMAScript's GetIterator(value, async): the async iterator of `value`, or its sync iterator
 * wrapped as an async one.
 *
 * @param value - The iterable.
 * @returns The async iterator record.
 */
function getAsyncIterator(value: unknown): IteratorRecord {
  const method = getMethod(value, Symbol.asyncIterator);
  if (method !== undefined) {
    return getIteratorFromMethod(value, method);
  }
  const syncMethod = getMethod(value, Symbol.iterator);
  if (syncMethod === undefined) {
    throw new TypeError("The value is neither an async iterable nor an iterable");
  }
  const asyncIterator = new AsyncFromSyncIterator(getIteratorFromMethod(value, syncMethod));
  return new IteratorRecord(asyncIterator, asyncIterator.next);
}

/**
 * The spec's ReadableStreamFromIterable.
 *
 * @param asyncIterable - The iterable or async iterable.
 * @returns A stream of its values.
 */
function readableStreamFromIterable<R>(asyncIterable: unknown): ReadableStream<R> {
  // WebIDL's `async_iterable` conversion accepts objects only, so strings are rejected.
  if (!isObject(asyncIterable)) {
    throw new TypeError("ReadableStream.from() needs an iterable or async iterable object");
  }
  let stream: ReadableStream<R> | undefined = undefined;
  const iteratorRecord = getAsyncIterator(asyncIterable);

  const pullAlgorithm = (): Promise<void> => {
    let nextResult: object;
    try {
      nextResult = iteratorNext(iteratorRecord);
    } catch (e) {
      return rejectedPromise(e);
    }
    return Promise.resolve(nextResult).then((iterResult: unknown): void => {
      if (!isObject(iterResult)) {
        throw new TypeError("The iterator result is not an object");
      }
      const controller = (stream as ReadableStream<R>)
        ._controller as ReadableStreamDefaultController<R>;
      if (iteratorComplete(iterResult)) {
        readableStreamDefaultControllerClose(controller);
      } else {
        readableStreamDefaultControllerEnqueue(controller, iteratorValue(iterResult) as R);
      }
    });
  };

  const cancelAlgorithm = (reason: unknown): Promise<void> => {
    const iterator = iteratorRecord.iterator;
    let returnResult: unknown;
    try {
      const returnMethod = getMethod(iterator, "return");
      if (returnMethod === undefined) {
        return resolvedVoid();
      }
      returnResult = returnMethod.call(iterator, reason);
    } catch (e) {
      return rejectedPromise(e);
    }
    return Promise.resolve(returnResult).then((iterResult: unknown): void => {
      if (!isObject(iterResult)) {
        throw new TypeError("The iterator result is not an object");
      }
    });
  };

  stream = createReadableStream<R>(noStart, pullAlgorithm, cancelAlgorithm, 0, sizeOne);
  return stream;
}

/** The state of a `ReadableStream` async iterator (WebIDL's async iterator internal slots). */
class ReadableStreamAsyncIteratorState<R> {
  readonly reader: ReadableStreamDefaultReader<R>;
  readonly preventCancel: boolean;
  ongoingPromise: Promise<IteratorResult<R, unknown>> | null = null;
  isFinished: boolean = false;

  constructor(reader: ReadableStreamDefaultReader<R>, preventCancel: boolean) {
    this.reader = reader;
    this.preventCancel = preventCancel;
  }
}

/** An empty async generator, used to reach `%AsyncIteratorPrototype%`. */
async function* emptyAsyncGenerator(): AsyncGenerator<never, void, unknown> {}

// The async iterator prototype's methods. They are enumerable, as WebIDL requires, because they are
// object literal methods; the object gets `%AsyncIteratorPrototype%` as its prototype on first use.
const readableStreamAsyncIteratorPrototype = {
  /**
   * The next chunk, or `done` once the stream is closed.
   *
   * @returns The iteration result.
   */
  next(): Promise<IteratorResult<unknown, unknown>> {
    return readableStreamAsyncIteratorNext(this);
  },

  /**
   * Stop iterating: cancel the stream (unless `preventCancel` was set) and release the lock.
   *
   * @param value - The cancellation reason, also returned as the result's value.
   * @returns The iteration result.
   */
  return(value: unknown): Promise<IteratorResult<unknown, unknown>> {
    return readableStreamAsyncIteratorReturn(this, value);
  },
};

// Set on first use: whether the prototype is linked, and each iterator's state.
let readableStreamAsyncIteratorPrototypeLinked: boolean = false;
let readableStreamAsyncIteratorStates:
  | WeakMap<object, ReadableStreamAsyncIteratorState<unknown>>
  | undefined = undefined;

/**
 * The map from iterators to their state, created on first use.
 *
 * @returns The map.
 */
function asyncIteratorStates(): WeakMap<object, ReadableStreamAsyncIteratorState<unknown>> {
  if (readableStreamAsyncIteratorStates === undefined) {
    readableStreamAsyncIteratorStates = new WeakMap<
      object,
      ReadableStreamAsyncIteratorState<unknown>
    >();
  }
  return readableStreamAsyncIteratorStates;
}

/**
 * Create an async iterator over `stream` (WebIDL's "asynchronous iterator initialization steps").
 *
 * @param stream - The stream.
 * @param options - The `ReadableStreamIteratorOptions`.
 * @returns The iterator.
 */
function createReadableStreamAsyncIterator<R>(
  stream: ReadableStream<R>,
  options: ReadableStreamIteratorOptions | undefined,
): ReadableStreamAsyncIterator<R> {
  if (options !== undefined && options !== null && !isObject(options)) {
    throw new TypeError("options must be an object");
  }
  const preventCancel =
    options === undefined || options === null ? false : Boolean(options.preventCancel);
  const reader = acquireReadableStreamDefaultReader(stream);
  if (!readableStreamAsyncIteratorPrototypeLinked) {
    const asyncIteratorPrototype: object | null = Object.getPrototypeOf(
      Object.getPrototypeOf(emptyAsyncGenerator.prototype),
    );
    Object.setPrototypeOf(readableStreamAsyncIteratorPrototype, asyncIteratorPrototype);
    readableStreamAsyncIteratorPrototypeLinked = true;
  }
  const iterator: ReadableStreamAsyncIterator<R> = Object.create(
    readableStreamAsyncIteratorPrototype,
  );
  const state = new ReadableStreamAsyncIteratorState<R>(reader, preventCancel);
  asyncIteratorStates().set(iterator, state as ReadableStreamAsyncIteratorState<unknown>);
  return iterator;
}

/**
 * The spec's "get the next iteration result" for a `ReadableStream` async iterator.
 *
 * @param state - The iterator's state.
 * @returns The next chunk, or `done` at the end.
 */
function readableStreamAsyncIteratorGetNext<R>(
  state: ReadableStreamAsyncIteratorState<R>,
): Promise<IteratorResult<R, unknown>> {
  const reader = state.reader;
  const promise = new StreamPromise<IteratorResult<R, unknown>>();
  const readRequest = new CallbackReadRequest<R>(
    (chunk: R): void => promise.resolve({ value: chunk, done: false }),
    (): void => {
      readableStreamDefaultReaderRelease(reader);
      promise.resolve({ value: undefined, done: true });
    },
    (e: unknown): void => {
      readableStreamDefaultReaderRelease(reader);
      promise.reject(e);
    },
  );
  readableStreamDefaultReaderRead(reader, readRequest);
  return promise.promise;
}

/**
 * The async iterator's `next()` (WebIDL): queue after any ongoing call, then read.
 *
 * @param iterator - The `this` value.
 * @returns The iteration result.
 */
function readableStreamAsyncIteratorNext(
  iterator: unknown,
): Promise<IteratorResult<unknown, unknown>> {
  const state = isObject(iterator) ? asyncIteratorStates().get(iterator) : undefined;
  if (state === undefined) {
    return rejectedPromise(new TypeError("Illegal invocation"));
  }

  const nextSteps = (): Promise<IteratorResult<unknown, unknown>> => {
    if (state.isFinished) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return readableStreamAsyncIteratorGetNext(state).then(
      (next: IteratorResult<unknown, unknown>): IteratorResult<unknown, unknown> => {
        state.ongoingPromise = null;
        if (next.done === true) {
          state.isFinished = true;
        }
        return next;
      },
      (reason: unknown): never => {
        state.ongoingPromise = null;
        state.isFinished = true;
        throw reason;
      },
    );
  };

  const ongoingPromise = state.ongoingPromise;
  const afterOngoingPromise =
    ongoingPromise === null ? nextSteps() : ongoingPromise.then(nextSteps, nextSteps);
  state.ongoingPromise = afterOngoingPromise;
  return afterOngoingPromise;
}

/**
 * The async iterator's `return()` (WebIDL): queue after any ongoing call, then stop iterating.
 *
 * @param iterator - The `this` value.
 * @param value - The cancellation reason.
 * @returns A done result carrying `value`.
 */
function readableStreamAsyncIteratorReturn(
  iterator: unknown,
  value: unknown,
): Promise<IteratorResult<unknown, unknown>> {
  const state = isObject(iterator) ? asyncIteratorStates().get(iterator) : undefined;
  if (state === undefined) {
    return rejectedPromise(new TypeError("Illegal invocation"));
  }

  // The spec's "asynchronous iterator return" steps for ReadableStream.
  const returnSteps = (): Promise<void> => {
    if (state.isFinished) {
      return resolvedVoid();
    }
    state.isFinished = true;
    const reader = state.reader;
    if (!state.preventCancel) {
      const result = readableStreamReaderGenericCancel(reader, value);
      readableStreamDefaultReaderRelease(reader);
      return result;
    }
    readableStreamDefaultReaderRelease(reader);
    return resolvedVoid();
  };

  const ongoingPromise = state.ongoingPromise;
  const afterOngoingPromise =
    ongoingPromise === null ? returnSteps() : ongoingPromise.then(returnSteps, returnSteps);
  const result = afterOngoingPromise.then(
    (): IteratorResult<unknown, unknown> => ({ value, done: true }),
  );
  state.ongoingPromise = result;
  return result;
}

/**
 * The spec's CreateReadableStream.
 *
 * @param startAlgorithm - Start steps.
 * @param pullAlgorithm - Pull steps.
 * @param cancelAlgorithm - Cancel steps.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 * @returns The stream.
 */
export function createReadableStream<R>(
  startAlgorithm: () => unknown,
  pullAlgorithm: () => Promise<void>,
  cancelAlgorithm: (reason: unknown) => Promise<void>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: R) => number,
): ReadableStream<R> {
  const stream = constructInternally((): ReadableStream<R> => new ReadableStream<R>());
  const controller = constructInternally(
    (): ReadableStreamDefaultController<R> => new ReadableStreamDefaultController<R>(),
  );
  setUpReadableStreamDefaultController(
    stream,
    controller,
    startAlgorithm,
    pullAlgorithm,
    cancelAlgorithm,
    highWaterMark,
    sizeAlgorithm,
  );
  return stream;
}

/**
 * The spec's CreateReadableByteStream.
 *
 * @param startAlgorithm - Start steps.
 * @param pullAlgorithm - Pull steps.
 * @param cancelAlgorithm - Cancel steps.
 * @returns The stream.
 */
export function createReadableByteStream(
  startAlgorithm: () => unknown,
  pullAlgorithm: () => Promise<void>,
  cancelAlgorithm: (reason: unknown) => Promise<void>,
): ReadableStream<Uint8Array> {
  const stream = constructInternally(
    (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>(),
  );
  const controller = constructInternally(
    (): ReadableByteStreamController => new ReadableByteStreamController(),
  );
  setUpReadableByteStreamController(
    stream,
    controller,
    startAlgorithm,
    pullAlgorithm,
    cancelAlgorithm,
    0,
    undefined,
  );
  return stream;
}

/**
 * The spec's IsReadableStreamLocked.
 *
 * @param stream - The stream.
 * @returns Whether a reader is attached.
 */
export function isReadableStreamLocked<R>(stream: ReadableStream<R>): boolean {
  return stream._reader !== undefined;
}

/**
 * The spec's ReadableStreamCancel.
 *
 * @param stream - The stream.
 * @param reason - The reason.
 * @returns A promise for completion.
 */
export function readableStreamCancel<R>(stream: ReadableStream<R>, reason: unknown): Promise<void> {
  stream._disturbed = true;
  if (stream._state === "closed") {
    return resolvedVoid();
  }
  if (stream._state === "errored") {
    return rejectedPromise(stream._storedError);
  }
  readableStreamClose(stream);
  const reader = stream._reader;
  if (reader !== undefined && reader instanceof ReadableStreamBYOBReader) {
    const readIntoRequests = reader._readIntoRequests.drain();
    for (const readIntoRequest of readIntoRequests) {
      readIntoRequest.closeSteps(undefined);
    }
  }
  const sourceCancelPromise = controllerCancelSteps(
    stream._controller as ReadableStreamController<R>,
    reason,
  );
  return sourceCancelPromise.then(ignoreValue);
}

/** Fulfilment handler mapping any value to undefined. */
function ignoreValue(): void {}

/**
 * The spec's ReadableStreamClose.
 *
 * @param stream - The stream.
 */
export function readableStreamClose<R>(stream: ReadableStream<R>): void {
  stream._state = "closed";
  const reader = stream._reader;
  if (reader === undefined) {
    return;
  }
  reader._closedPromise.resolve(undefined);
  if (reader instanceof ReadableStreamDefaultReader) {
    const readRequests = reader._readRequests.drain();
    for (const readRequest of readRequests) {
      readRequest.closeSteps();
    }
  }
}

/**
 * The spec's ReadableStreamError.
 *
 * @param stream - The stream.
 * @param e - The error.
 */
export function readableStreamError<R>(stream: ReadableStream<R>, e: unknown): void {
  stream._state = "errored";
  stream._storedError = e;
  const reader = stream._reader;
  if (reader === undefined) {
    return;
  }
  reader._closedPromise.reject(e);
  reader._closedPromise.markHandled();
  if (reader instanceof ReadableStreamDefaultReader) {
    readableStreamDefaultReaderErrorReadRequests(reader, e);
  } else if (reader instanceof ReadableStreamBYOBReader) {
    readableStreamBYOBReaderErrorReadIntoRequests(reader, e);
  }
}

/**
 * The spec's ReadableStreamAddReadRequest.
 *
 * @param stream - The stream.
 * @param readRequest - The request.
 */
function readableStreamAddReadRequest<R>(
  stream: ReadableStream<R>,
  readRequest: ReadRequest<R>,
): void {
  (stream._reader as ReadableStreamDefaultReader<R>)._readRequests.push(readRequest);
}

/**
 * The spec's ReadableStreamAddReadIntoRequest.
 *
 * @param stream - The stream.
 * @param readIntoRequest - The request.
 */
function readableStreamAddReadIntoRequest(
  stream: ReadableStream<Uint8Array>,
  readIntoRequest: ReadIntoRequest,
): void {
  (stream._reader as ReadableStreamBYOBReader)._readIntoRequests.push(readIntoRequest);
}

/**
 * The spec's ReadableStreamFulfillReadRequest.
 *
 * @param stream - The stream.
 * @param chunk - The chunk.
 * @param done - Whether this is the end.
 */
function readableStreamFulfillReadRequest<R>(
  stream: ReadableStream<R>,
  chunk: R,
  done: boolean,
): void {
  const reader = stream._reader as ReadableStreamDefaultReader<R>;
  const readRequest = reader._readRequests.shift();
  if (done) {
    readRequest.closeSteps();
  } else {
    readRequest.chunkSteps(chunk);
  }
}

/**
 * The spec's ReadableStreamFulfillReadIntoRequest.
 *
 * @param stream - The stream.
 * @param chunk - The view.
 * @param done - Whether this is the end.
 */
function readableStreamFulfillReadIntoRequest(
  stream: ReadableStream<Uint8Array>,
  chunk: ArrayBufferView,
  done: boolean,
): void {
  const reader = stream._reader as ReadableStreamBYOBReader;
  const readIntoRequest = reader._readIntoRequests.shift();
  if (done) {
    readIntoRequest.closeSteps(chunk);
  } else {
    readIntoRequest.chunkSteps(chunk);
  }
}

/**
 * The spec's ReadableStreamGetNumReadRequests.
 *
 * @param stream - The stream.
 * @returns The count.
 */
function readableStreamGetNumReadRequests<R>(stream: ReadableStream<R>): number {
  return (stream._reader as ReadableStreamDefaultReader<R>)._readRequests.length;
}

/**
 * The spec's ReadableStreamGetNumReadIntoRequests.
 *
 * @param stream - The stream.
 * @returns The count.
 */
function readableStreamGetNumReadIntoRequests(stream: ReadableStream<Uint8Array>): number {
  return (stream._reader as ReadableStreamBYOBReader)._readIntoRequests.length;
}

/**
 * The spec's ReadableStreamHasDefaultReader.
 *
 * @param stream - The stream.
 * @returns Whether a default reader is attached.
 */
function readableStreamHasDefaultReader<R>(stream: ReadableStream<R>): boolean {
  const reader = stream._reader;
  return reader !== undefined && reader instanceof ReadableStreamDefaultReader;
}

/**
 * The spec's ReadableStreamHasBYOBReader.
 *
 * @param stream - The stream.
 * @returns Whether a BYOB reader is attached.
 */
function readableStreamHasBYOBReader<R>(stream: ReadableStream<R>): boolean {
  const reader = stream._reader;
  return reader !== undefined && reader instanceof ReadableStreamBYOBReader;
}

// ---------------------------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------------------------

/**
 * The spec's ReadableStreamReaderGenericCancel, behind both readers' `cancel()`.
 *
 * @param reader - The reader.
 * @param reason - The reason.
 * @returns A promise for completion.
 */
function readableStreamReaderGenericCancel<R>(
  reader: ReadableStreamReader<R>,
  reason: unknown,
): Promise<void> {
  const stream = reader._stream;
  if (stream === undefined) {
    return rejectedPromise(new TypeError("The reader has been released"));
  }
  return readableStreamCancel<unknown>(stream, reason);
}

/**
 * The spec's ReadableStreamReaderGenericInitialize. The caller has set `reader`'s stream.
 *
 * @param reader - The reader.
 * @param stream - The stream.
 */
function readableStreamReaderGenericInitialize<R>(
  reader: ReadableStreamReader<R>,
  stream: ReadableStream<R>,
): void {
  stream._reader = reader;
  if (stream._state === "readable") {
    reader._closedPromise = new StreamPromise<void>();
  } else if (stream._state === "closed") {
    reader._closedPromise = resolvedStreamPromise<void>(undefined);
  } else {
    reader._closedPromise = rejectedStreamPromise<void>(stream._storedError);
  }
}

/**
 * The spec's ReadableStreamReaderGenericRelease.
 *
 * @param reader - The reader.
 * @param stream - The reader's stream.
 */
function readableStreamReaderGenericRelease<R>(
  reader: ReadableStreamReader<R>,
  stream: ReadableStream<R>,
): void {
  const error = new TypeError("The reader's lock was released");
  if (stream._state === "readable") {
    reader._closedPromise.reject(error);
  } else {
    reader._closedPromise = rejectedStreamPromise<void>(error);
  }
  reader._closedPromise.markHandled();
  controllerReleaseSteps(stream._controller as ReadableStreamController<R>);
  stream._reader = undefined;
  reader._stream = undefined;
}

/** A reader that receives chunks as they are produced. */
export class ReadableStreamDefaultReader<R = unknown> {
  /** @internal */
  _stream: ReadableStream<R> | undefined = undefined;
  /** @internal */
  _closedPromise: StreamPromise<void> = new StreamPromise<void>();
  /** @internal */
  _readRequests: SimpleQueue<ReadRequest<R>> = new SimpleQueue<ReadRequest<R>>();

  /**
   * Lock `stream` to a new reader.
   *
   * @param stream - The stream.
   */
  constructor(stream: ReadableStream<R>) {
    if (!isReadableStream(stream)) {
      throw new TypeError("Argument must be a ReadableStream");
    }
    if (isReadableStreamLocked(stream)) {
      throw new TypeError("The stream is already locked");
    }
    this._stream = stream;
    readableStreamReaderGenericInitialize<R>(this, stream);
  }

  /** A promise that fulfils when the stream closes, or rejects if it errors or the lock is released. */
  get closed(): Promise<void> {
    return this._closedPromise.promise;
  }

  /**
   * Cancel the stream.
   *
   * @param reason - The reason.
   * @returns A promise for completion.
   */
  cancel(reason?: unknown): Promise<void> {
    return readableStreamReaderGenericCancel<R>(this, reason);
  }

  /**
   * Read the next chunk.
   *
   * @returns The chunk, or `done` once the stream is closed.
   */
  read(): Promise<ReadableStreamReadResult<R>> {
    if (this._stream === undefined) {
      return rejectedPromise(new TypeError("The reader has been released"));
    }
    const promise = new StreamPromise<ReadableStreamReadResult<R>>();
    const readRequest = new CallbackReadRequest<R>(
      (chunk: R): void => promise.resolve({ value: chunk, done: false }),
      (): void => promise.resolve({ value: undefined, done: true }),
      (e: unknown): void => promise.reject(e),
    );
    readableStreamDefaultReaderRead(this, readRequest);
    return promise.promise;
  }

  /** Release the lock; pending reads reject. */
  releaseLock(): void {
    if (this._stream === undefined) {
      return;
    }
    readableStreamDefaultReaderRelease(this);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ReadableStreamDefaultReader";
  }
}

/** A reader of a readable byte stream that reads bytes into caller-supplied views. */
export class ReadableStreamBYOBReader {
  /** @internal */
  _stream: ReadableStream<Uint8Array> | undefined = undefined;
  /** @internal */
  _closedPromise: StreamPromise<void> = new StreamPromise<void>();
  /** @internal */
  _readIntoRequests: SimpleQueue<ReadIntoRequest> = new SimpleQueue<ReadIntoRequest>();

  /**
   * Lock the byte stream `stream` to a new BYOB reader.
   *
   * @param stream - The stream.
   */
  constructor(stream: ReadableStream<Uint8Array>) {
    if (!isReadableStream(stream)) {
      throw new TypeError("Argument must be a ReadableStream");
    }
    setUpReadableStreamBYOBReader(this, stream);
  }

  /** A promise that fulfils when the stream closes, or rejects if it errors or the lock is released. */
  get closed(): Promise<void> {
    return this._closedPromise.promise;
  }

  /**
   * Cancel the stream.
   *
   * @param reason - The reason.
   * @returns A promise for completion.
   */
  cancel(reason?: unknown): Promise<void> {
    return readableStreamReaderGenericCancel<Uint8Array>(this, reason);
  }

  /**
   * Read into `view`.
   *
   * @param view - Where to put the bytes. Its buffer is transferred.
   * @param options - `min`: the minimum number of elements to wait for.
   * @returns The filled view (a new view over the transferred buffer), or `done`.
   */
  read<T extends ArrayBufferView>(
    view: T,
    options?: ReadableStreamBYOBReaderReadOptions,
  ): Promise<ReadableStreamReadResult<T>> {
    if (view === undefined || view === null || !ArrayBuffer.isView(view)) {
      return rejectedPromise(new TypeError("view must be an ArrayBufferView"));
    }
    let min = 1;
    try {
      const requested = options === undefined || options === null ? undefined : options.min;
      if (requested !== undefined) {
        min = enforceRangeUnsignedLongLong(requested, "min");
      }
      viewBuffer(view);
    } catch (e) {
      return rejectedPromise(e);
    }
    if (view.byteLength === 0) {
      return rejectedPromise(new TypeError("view must have non-zero byteLength"));
    }
    if (viewBuffer(view).byteLength === 0) {
      return rejectedPromise(new TypeError("view's buffer must have non-zero byteLength"));
    }
    if (isDetachedBuffer(viewBuffer(view))) {
      return rejectedPromise(new TypeError("view's buffer is detached"));
    }
    if (min === 0) {
      return rejectedPromise(new TypeError("min must be greater than 0"));
    }
    if (isTypedArray(view)) {
      if (min > viewElementCount(view)) {
        return rejectedPromise(new RangeError("min must not exceed the view's length"));
      }
    } else if (min > view.byteLength) {
      return rejectedPromise(new RangeError("min must not exceed the view's byteLength"));
    }
    if (this._stream === undefined) {
      return rejectedPromise(new TypeError("The reader has been released"));
    }

    const promise = new StreamPromise<ReadableStreamReadResult<T>>();
    const readIntoRequest = new ReadIntoRequest(
      (chunk: ArrayBufferView): void => promise.resolve({ value: chunk as T, done: false }),
      (chunk: ArrayBufferView | undefined): void =>
        promise.resolve({ value: chunk === undefined ? undefined : (chunk as T), done: true }),
      (e: unknown): void => promise.reject(e),
    );
    readableStreamBYOBReaderRead(this, view, min, readIntoRequest);
    return promise.promise;
  }

  /** Release the lock; pending reads reject. */
  releaseLock(): void {
    if (this._stream === undefined) {
      return;
    }
    readableStreamBYOBReaderRelease(this);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ReadableStreamBYOBReader";
  }
}

/**
 * The spec's AcquireReadableStreamDefaultReader.
 *
 * @param stream - The stream.
 * @returns A new reader.
 */
export function acquireReadableStreamDefaultReader<R>(
  stream: ReadableStream<R>,
): ReadableStreamDefaultReader<R> {
  return new ReadableStreamDefaultReader<R>(stream);
}

/**
 * The spec's AcquireReadableStreamBYOBReader.
 *
 * @param stream - The stream.
 * @returns A new reader.
 */
function acquireReadableStreamBYOBReader(
  stream: ReadableStream<Uint8Array>,
): ReadableStreamBYOBReader {
  return new ReadableStreamBYOBReader(stream);
}

/**
 * The spec's SetUpReadableStreamBYOBReader.
 *
 * @param reader - The reader.
 * @param stream - The stream.
 */
function setUpReadableStreamBYOBReader(
  reader: ReadableStreamBYOBReader,
  stream: ReadableStream<Uint8Array>,
): void {
  if (isReadableStreamLocked(stream)) {
    throw new TypeError("The stream is already locked");
  }
  if (!(stream._controller instanceof ReadableByteStreamController)) {
    throw new TypeError("BYOB readers need a readable byte stream");
  }
  reader._stream = stream;
  readableStreamReaderGenericInitialize<Uint8Array>(reader, stream);
}

/**
 * The spec's ReadableStreamDefaultReaderRead.
 *
 * @param reader - The reader.
 * @param readRequest - The request.
 */
export function readableStreamDefaultReaderRead<R>(
  reader: ReadableStreamDefaultReader<R>,
  readRequest: ReadRequest<R>,
): void {
  const stream = reader._stream as ReadableStream<R>;
  stream._disturbed = true;
  if (stream._state === "closed") {
    readRequest.closeSteps();
  } else if (stream._state === "errored") {
    readRequest.errorSteps(stream._storedError);
  } else {
    controllerPullSteps(stream._controller as ReadableStreamController<R>, readRequest);
  }
}

/**
 * The spec's ReadableStreamDefaultReaderRelease.
 *
 * @param reader - The reader.
 */
export function readableStreamDefaultReaderRelease<R>(
  reader: ReadableStreamDefaultReader<R>,
): void {
  readableStreamReaderGenericRelease<R>(reader, reader._stream as ReadableStream<R>);
  readableStreamDefaultReaderErrorReadRequests(
    reader,
    new TypeError("The reader's lock was released"),
  );
}

/**
 * The spec's ReadableStreamDefaultReaderErrorReadRequests.
 *
 * @param reader - The reader.
 * @param e - The error.
 */
function readableStreamDefaultReaderErrorReadRequests<R>(
  reader: ReadableStreamDefaultReader<R>,
  e: unknown,
): void {
  const readRequests = reader._readRequests.drain();
  for (const readRequest of readRequests) {
    readRequest.errorSteps(e);
  }
}

/**
 * The spec's ReadableStreamBYOBReaderRead.
 *
 * @param reader - The reader.
 * @param view - The view.
 * @param min - Minimum element count.
 * @param readIntoRequest - The request.
 */
function readableStreamBYOBReaderRead(
  reader: ReadableStreamBYOBReader,
  view: ArrayBufferView,
  min: number,
  readIntoRequest: ReadIntoRequest,
): void {
  const stream = reader._stream as ReadableStream<Uint8Array>;
  stream._disturbed = true;
  if (stream._state === "errored") {
    readIntoRequest.errorSteps(stream._storedError);
  } else {
    readableByteStreamControllerPullInto(
      stream._controller as ReadableByteStreamController,
      view,
      min,
      readIntoRequest,
    );
  }
}

/**
 * The spec's ReadableStreamBYOBReaderRelease.
 *
 * @param reader - The reader.
 */
function readableStreamBYOBReaderRelease(reader: ReadableStreamBYOBReader): void {
  readableStreamReaderGenericRelease<Uint8Array>(
    reader,
    reader._stream as ReadableStream<Uint8Array>,
  );
  readableStreamBYOBReaderErrorReadIntoRequests(
    reader,
    new TypeError("The reader's lock was released"),
  );
}

/**
 * The spec's ReadableStreamBYOBReaderErrorReadIntoRequests.
 *
 * @param reader - The reader.
 * @param e - The error.
 */
function readableStreamBYOBReaderErrorReadIntoRequests(
  reader: ReadableStreamBYOBReader,
  e: unknown,
): void {
  const readIntoRequests = reader._readIntoRequests.drain();
  for (const readIntoRequest of readIntoRequests) {
    readIntoRequest.errorSteps(e);
  }
}

// ---------------------------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------------------------

/** Controls a default (non-byte) readable stream. */
export class ReadableStreamDefaultController<R = unknown> {
  /** @internal */
  _stream: ReadableStream<R> | undefined = undefined;
  /** @internal */
  _queue: SimpleQueue<ValueWithSize<R>> = new SimpleQueue<ValueWithSize<R>>();
  /** @internal */
  _queueTotalSize: number = 0;
  /** @internal */
  _started: boolean = false;
  /** @internal */
  _closeRequested: boolean = false;
  /** @internal */
  _pullAgain: boolean = false;
  /** @internal */
  _pulling: boolean = false;
  /** @internal */
  _strategyHWM: number = 0;
  /**
   * Takes chunks of type `R`; the chunk type is erased here so that `ReadableStream<R>` stays
   * covariant in `R`.
   *
   * @internal
   */
  _strategySizeAlgorithm: ((chunk: unknown) => number) | undefined = undefined;
  /** @internal */
  _pullAlgorithm: (() => Promise<void>) | undefined = undefined;
  /** @internal */
  _cancelAlgorithm: ((reason: unknown) => Promise<void>) | undefined = undefined;

  /** Not constructible by user code. */
  constructor() {
    assertInternalConstruction();
  }

  /** How much more the stream wants, or null if errored. */
  get desiredSize(): number | null {
    return readableStreamDefaultControllerGetDesiredSize(this);
  }

  /** Close the stream once queued chunks are read. */
  close(): void {
    if (!readableStreamDefaultControllerCanCloseOrEnqueue(this)) {
      throw new TypeError("The stream is not in a state that permits close");
    }
    readableStreamDefaultControllerClose(this);
  }

  /**
   * Queue a chunk.
   *
   * @param chunk - The chunk.
   */
  enqueue(chunk: R): void {
    if (!readableStreamDefaultControllerCanCloseOrEnqueue(this)) {
      throw new TypeError("The stream is not in a state that permits enqueue");
    }
    readableStreamDefaultControllerEnqueue(this, chunk);
  }

  /**
   * Error the stream.
   *
   * @param e - The error.
   */
  error(e?: unknown): void {
    readableStreamDefaultControllerError(this, e);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ReadableStreamDefaultController";
  }
}

/**
 * The spec's ResetQueue for a default controller.
 *
 * @param controller - The controller.
 */
function resetQueue<R>(controller: ReadableStreamDefaultController<R>): void {
  controller._queue = new SimpleQueue<ValueWithSize<R>>();
  controller._queueTotalSize = 0;
}

/**
 * The spec's DequeueValue for a default controller.
 *
 * @param controller - The controller.
 * @returns The first chunk.
 */
function dequeueValue<R>(controller: ReadableStreamDefaultController<R>): R {
  const pair = controller._queue.shift();
  controller._queueTotalSize -= pair.size;
  if (controller._queueTotalSize < 0) {
    controller._queueTotalSize = 0;
  }
  return pair.value;
}

/**
 * The spec's SetUpReadableStreamDefaultControllerFromUnderlyingSource.
 *
 * @param stream - The stream.
 * @param source - The source.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 */
function setUpReadableStreamDefaultControllerFromUnderlyingSource<R>(
  stream: ReadableStream<R>,
  source: UnderlyingSourceDict<R>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: R) => number,
): void {
  const controller = constructInternally(
    (): ReadableStreamDefaultController<R> => new ReadableStreamDefaultController<R>(),
  );
  const start = source.start;
  const startAlgorithm = (): unknown => (start === undefined ? undefined : start(controller));
  const pullAlgorithm = sourcePullAlgorithm(source.pull, controller);
  const cancelAlgorithm = sourceCancelAlgorithm(source.cancel);
  setUpReadableStreamDefaultControllerWithStart(
    stream,
    controller,
    startAlgorithm,
    pullAlgorithm,
    cancelAlgorithm,
    highWaterMark,
    sizeAlgorithm,
  );
}

/**
 * The spec's SetUpReadableStreamDefaultController, for internal start algorithms.
 *
 * @param stream - The stream.
 * @param controller - The controller.
 * @param startAlgorithm - Start steps.
 * @param pullAlgorithm - Pull steps.
 * @param cancelAlgorithm - Cancel steps.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 */
function setUpReadableStreamDefaultController<R>(
  stream: ReadableStream<R>,
  controller: ReadableStreamDefaultController<R>,
  startAlgorithm: () => unknown,
  pullAlgorithm: () => Promise<void>,
  cancelAlgorithm: (reason: unknown) => Promise<void>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: R) => number,
): void {
  setUpReadableStreamDefaultControllerWithStart(
    stream,
    controller,
    startAlgorithm,
    pullAlgorithm,
    cancelAlgorithm,
    highWaterMark,
    sizeAlgorithm,
  );
}

/**
 * The spec's SetUpReadableStreamDefaultController.
 *
 * @param stream - The stream.
 * @param controller - The controller.
 * @param startAlgorithm - Start steps; may return a promise or nothing.
 * @param pullAlgorithm - Pull steps.
 * @param cancelAlgorithm - Cancel steps.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 */
function setUpReadableStreamDefaultControllerWithStart<R>(
  stream: ReadableStream<R>,
  controller: ReadableStreamDefaultController<R>,
  startAlgorithm: () => unknown,
  pullAlgorithm: () => Promise<void>,
  cancelAlgorithm: (reason: unknown) => Promise<void>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: R) => number,
): void {
  controller._stream = stream;
  resetQueue(controller);
  controller._started = false;
  controller._closeRequested = false;
  controller._pullAgain = false;
  controller._pulling = false;
  controller._strategySizeAlgorithm = sizeAlgorithm as (chunk: unknown) => number;
  controller._strategyHWM = highWaterMark;
  controller._pullAlgorithm = pullAlgorithm;
  controller._cancelAlgorithm = cancelAlgorithm;
  stream._controller = controller;

  // A synchronous throw from start propagates out of the constructor.
  const startResult = startAlgorithm();
  promiseFromResult(startResult).then(
    (): void => {
      controller._started = true;
      readableStreamDefaultControllerCallPullIfNeeded(controller);
    },
    (r: unknown): void => {
      readableStreamDefaultControllerError(controller, r);
    },
  );
}

/**
 * The spec's ReadableStreamDefaultControllerCallPullIfNeeded.
 *
 * @param controller - The controller.
 */
function readableStreamDefaultControllerCallPullIfNeeded<R>(
  controller: ReadableStreamDefaultController<R>,
): void {
  if (!readableStreamDefaultControllerShouldCallPull(controller)) {
    return;
  }
  if (controller._pulling) {
    controller._pullAgain = true;
    return;
  }
  controller._pulling = true;
  const pullPromise = (controller._pullAlgorithm as () => Promise<void>)();
  pullPromise.then(
    (): void => {
      controller._pulling = false;
      if (controller._pullAgain) {
        controller._pullAgain = false;
        readableStreamDefaultControllerCallPullIfNeeded(controller);
      }
    },
    (e: unknown): void => {
      readableStreamDefaultControllerError(controller, e);
    },
  );
}

/**
 * The spec's ReadableStreamDefaultControllerShouldCallPull.
 *
 * @param controller - The controller.
 * @returns Whether to pull.
 */
function readableStreamDefaultControllerShouldCallPull<R>(
  controller: ReadableStreamDefaultController<R>,
): boolean {
  const stream = controller._stream as ReadableStream<R>;
  if (!readableStreamDefaultControllerCanCloseOrEnqueue(controller)) {
    return false;
  }
  if (!controller._started) {
    return false;
  }
  if (isReadableStreamLocked(stream) && readableStreamGetNumReadRequests(stream) > 0) {
    return true;
  }
  const desiredSize = readableStreamDefaultControllerGetDesiredSize(controller) as number;
  return desiredSize > 0;
}

/**
 * The spec's ReadableStreamDefaultControllerClearAlgorithms.
 *
 * @param controller - The controller.
 */
function readableStreamDefaultControllerClearAlgorithms<R>(
  controller: ReadableStreamDefaultController<R>,
): void {
  controller._pullAlgorithm = undefined;
  controller._cancelAlgorithm = undefined;
  controller._strategySizeAlgorithm = undefined;
}

/**
 * The spec's ReadableStreamDefaultControllerClose.
 *
 * @param controller - The controller.
 */
export function readableStreamDefaultControllerClose<R>(
  controller: ReadableStreamDefaultController<R>,
): void {
  if (!readableStreamDefaultControllerCanCloseOrEnqueue(controller)) {
    return;
  }
  const stream = controller._stream as ReadableStream<R>;
  controller._closeRequested = true;
  if (controller._queue.length === 0) {
    readableStreamDefaultControllerClearAlgorithms(controller);
    readableStreamClose(stream);
  }
}

/**
 * The spec's ReadableStreamDefaultControllerEnqueue.
 *
 * @param controller - The controller.
 * @param chunk - The chunk.
 */
export function readableStreamDefaultControllerEnqueue<R>(
  controller: ReadableStreamDefaultController<R>,
  chunk: R,
): void {
  if (!readableStreamDefaultControllerCanCloseOrEnqueue(controller)) {
    return;
  }
  const stream = controller._stream as ReadableStream<R>;
  if (isReadableStreamLocked(stream) && readableStreamGetNumReadRequests(stream) > 0) {
    readableStreamFulfillReadRequest(stream, chunk, false);
  } else {
    let chunkSize: number;
    try {
      chunkSize = (controller._strategySizeAlgorithm as (chunk: unknown) => number)(chunk);
    } catch (e) {
      readableStreamDefaultControllerError(controller, e);
      throw e;
    }
    const size = Number(chunkSize);
    if (!isNonNegativeNumber(size) || size === Infinity) {
      const error = new RangeError("Chunk size must be a finite, non-negative number");
      readableStreamDefaultControllerError(controller, error);
      throw error;
    }
    controller._queue.push(new ValueWithSize<R>(chunk, size, false));
    controller._queueTotalSize += size;
  }
  readableStreamDefaultControllerCallPullIfNeeded(controller);
}

/**
 * The spec's ReadableStreamDefaultControllerError.
 *
 * @param controller - The controller.
 * @param e - The error.
 */
export function readableStreamDefaultControllerError<R>(
  controller: ReadableStreamDefaultController<R>,
  e: unknown,
): void {
  const stream = controller._stream as ReadableStream<R>;
  if (stream._state !== "readable") {
    return;
  }
  resetQueue(controller);
  readableStreamDefaultControllerClearAlgorithms(controller);
  readableStreamError(stream, e);
}

/**
 * The spec's ReadableStreamDefaultControllerGetDesiredSize.
 *
 * @param controller - The controller.
 * @returns The desired size, or null if errored.
 */
export function readableStreamDefaultControllerGetDesiredSize<R>(
  controller: ReadableStreamDefaultController<R>,
): number | null {
  const state = (controller._stream as ReadableStream<R>)._state;
  if (state === "errored") {
    return null;
  }
  if (state === "closed") {
    return 0;
  }
  return controller._strategyHWM - controller._queueTotalSize;
}

/**
 * The spec's ReadableStreamDefaultControllerHasBackpressure.
 *
 * @param controller - The controller.
 * @returns Whether there is backpressure.
 */
export function readableStreamDefaultControllerHasBackpressure<R>(
  controller: ReadableStreamDefaultController<R>,
): boolean {
  return !readableStreamDefaultControllerShouldCallPull(controller);
}

/**
 * The spec's ReadableStreamDefaultControllerCanCloseOrEnqueue.
 *
 * @param controller - The controller.
 * @returns Whether close or enqueue is allowed.
 */
export function readableStreamDefaultControllerCanCloseOrEnqueue<R>(
  controller: ReadableStreamDefaultController<R>,
): boolean {
  return (
    !controller._closeRequested && (controller._stream as ReadableStream<R>)._state === "readable"
  );
}

// ---------------------------------------------------------------------------------------------
// Byte streams
// ---------------------------------------------------------------------------------------------

/** The spec's readable byte stream queue entry. */
class ByteQueueEntry {
  buffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;

  constructor(buffer: ArrayBuffer, byteOffset: number, byteLength: number) {
    this.buffer = buffer;
    this.byteOffset = byteOffset;
    this.byteLength = byteLength;
  }
}

/** The kind of reader a pull-into descriptor was made for. */
type ReaderType = "default" | "byob" | "none";

/** The spec's pull-into descriptor. */
class PullIntoDescriptor {
  buffer: ArrayBuffer;
  bufferByteLength: number;
  byteOffset: number;
  byteLength: number;
  bytesFilled: number = 0;
  minimumFill: number;
  elementSize: number;
  viewKind: ViewKind;
  readerType: ReaderType;

  constructor(
    buffer: ArrayBuffer,
    byteOffset: number,
    byteLength: number,
    minimumFill: number,
    elementSize: number,
    viewKind: ViewKind,
    readerType: ReaderType,
  ) {
    this.buffer = buffer;
    this.bufferByteLength = buffer.byteLength;
    this.byteOffset = byteOffset;
    this.byteLength = byteLength;
    this.minimumFill = minimumFill;
    this.elementSize = elementSize;
    this.viewKind = viewKind;
    this.readerType = readerType;
  }
}

/** The current BYOB read request seen by a byte source. */
export class ReadableStreamBYOBRequest {
  /** @internal */
  _controller: ReadableByteStreamController | undefined = undefined;
  /** @internal */
  _view: Uint8Array | null = null;

  /** Not constructible by user code. */
  constructor() {
    assertInternalConstruction();
  }

  /** The view to write into, or null once responded to. */
  get view(): Uint8Array | null {
    return this._view;
  }

  /**
   * Report that `bytesWritten` bytes were written into `view`.
   *
   * @param bytesWritten - The byte count.
   */
  respond(bytesWritten: number): void {
    const written = enforceRangeUnsignedLongLong(bytesWritten, "bytesWritten");
    if (this._controller === undefined) {
      throw new TypeError("This BYOB request has been invalidated");
    }
    if (isDetachedBuffer(viewBuffer(this._view as Uint8Array))) {
      throw new TypeError("The view's buffer has been detached");
    }
    readableByteStreamControllerRespond(this._controller, written);
  }

  /**
   * Respond with a new view over the same buffer, holding the bytes written.
   *
   * @param view - The new view.
   */
  respondWithNewView(view: ArrayBufferView): void {
    if (view === undefined || view === null || !ArrayBuffer.isView(view)) {
      throw new TypeError("view must be an ArrayBufferView");
    }
    if (this._controller === undefined) {
      throw new TypeError("This BYOB request has been invalidated");
    }
    if (isDetachedBuffer(viewBuffer(view))) {
      throw new TypeError("The view's buffer has been detached");
    }
    readableByteStreamControllerRespondWithNewView(this._controller, view);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ReadableStreamBYOBRequest";
  }
}

/** Controls a readable byte stream. */
export class ReadableByteStreamController {
  /** @internal */
  _stream: ReadableStream<Uint8Array> | undefined = undefined;
  /** @internal */
  _autoAllocateChunkSize: number | undefined = undefined;
  /** @internal */
  _byobRequest: ReadableStreamBYOBRequest | null = null;
  /** @internal */
  _closeRequested: boolean = false;
  /** @internal */
  _pullAgain: boolean = false;
  /** @internal */
  _pulling: boolean = false;
  /** @internal */
  _started: boolean = false;
  /** @internal */
  _pendingPullIntos: SimpleQueue<PullIntoDescriptor> = new SimpleQueue<PullIntoDescriptor>();
  /** @internal */
  _queue: SimpleQueue<ByteQueueEntry> = new SimpleQueue<ByteQueueEntry>();
  /** @internal */
  _queueTotalSize: number = 0;
  /** @internal */
  _strategyHWM: number = 0;
  /** @internal */
  _pullAlgorithm: (() => Promise<void>) | undefined = undefined;
  /** @internal */
  _cancelAlgorithm: ((reason: unknown) => Promise<void>) | undefined = undefined;

  /** Not constructible by user code. */
  constructor() {
    assertInternalConstruction();
  }

  /** The current BYOB request, or null. */
  get byobRequest(): ReadableStreamBYOBRequest | null {
    return readableByteStreamControllerGetBYOBRequest(this);
  }

  /** How much more the stream wants, or null if errored. */
  get desiredSize(): number | null {
    return readableByteStreamControllerGetDesiredSize(this);
  }

  /** Close the stream once queued bytes are read. */
  close(): void {
    if (this._closeRequested) {
      throw new TypeError("The stream is already closing");
    }
    if ((this._stream as ReadableStream<Uint8Array>)._state !== "readable") {
      throw new TypeError("The stream is not readable");
    }
    readableByteStreamControllerClose(this);
  }

  /**
   * Queue bytes. The view's buffer is transferred.
   *
   * @param chunk - The bytes.
   */
  enqueue(chunk: ArrayBufferView): void {
    if (chunk === undefined || chunk === null || !ArrayBuffer.isView(chunk)) {
      throw new TypeError("chunk must be an ArrayBufferView");
    }
    if (chunk.byteLength === 0) {
      throw new TypeError("chunk must have non-zero byteLength");
    }
    if (viewBuffer(chunk).byteLength === 0) {
      throw new TypeError("chunk's buffer must have non-zero byteLength");
    }
    if (this._closeRequested) {
      throw new TypeError("The stream is closing");
    }
    if ((this._stream as ReadableStream<Uint8Array>)._state !== "readable") {
      throw new TypeError("The stream is not readable");
    }
    readableByteStreamControllerEnqueue(this, chunk);
  }

  /**
   * Error the stream.
   *
   * @param e - The error.
   */
  error(e?: unknown): void {
    readableByteStreamControllerError(this, e);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ReadableByteStreamController";
  }
}

// The controllers' internal methods ([[CancelSteps]], [[PullSteps]], [[ReleaseSteps]]) are module
// functions dispatching on the controller's class, so they don't appear on the prototypes.

/**
 * The spec's [[CancelSteps]].
 *
 * @param controller - The controller.
 * @param reason - The reason.
 * @returns The source's cancel result.
 */
function controllerCancelSteps<R>(
  controller: ReadableStreamController<R>,
  reason: unknown,
): Promise<void> {
  if (controller instanceof ReadableByteStreamController) {
    readableByteStreamControllerClearPendingPullIntos(controller);
    resetByteQueue(controller);
    const result = (controller._cancelAlgorithm as (reason: unknown) => Promise<void>)(reason);
    readableByteStreamControllerClearAlgorithms(controller);
    return result;
  }
  resetQueue(controller);
  const result = (controller._cancelAlgorithm as (reason: unknown) => Promise<void>)(reason);
  readableStreamDefaultControllerClearAlgorithms(controller);
  return result;
}

/**
 * The spec's [[PullSteps]].
 *
 * @param controller - The controller.
 * @param readRequest - The request.
 */
function controllerPullSteps<R>(
  controller: ReadableStreamController<R>,
  readRequest: ReadRequest<R>,
): void {
  if (controller instanceof ReadableByteStreamController) {
    byteControllerPullSteps(controller, readRequest as ReadRequest<Uint8Array>);
    return;
  }
  const defaultController = controller;
  const stream = defaultController._stream as ReadableStream<R>;
  if (defaultController._queue.length > 0) {
    const chunk = dequeueValue(defaultController);
    if (defaultController._closeRequested && defaultController._queue.length === 0) {
      readableStreamDefaultControllerClearAlgorithms(defaultController);
      readableStreamClose(stream);
    } else {
      readableStreamDefaultControllerCallPullIfNeeded(defaultController);
    }
    readRequest.chunkSteps(chunk);
  } else {
    readableStreamAddReadRequest(stream, readRequest);
    readableStreamDefaultControllerCallPullIfNeeded(defaultController);
  }
}

/**
 * The byte stream controller's [[PullSteps]].
 *
 * @param controller - The controller.
 * @param readRequest - The request.
 */
function byteControllerPullSteps(
  controller: ReadableByteStreamController,
  readRequest: ReadRequest<Uint8Array>,
): void {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  if (controller._queueTotalSize > 0) {
    readableByteStreamControllerFillReadRequestFromQueue(controller, readRequest);
    return;
  }
  const autoAllocateChunkSize = controller._autoAllocateChunkSize;
  if (autoAllocateChunkSize !== undefined) {
    let buffer: ArrayBuffer;
    try {
      buffer = new ArrayBuffer(autoAllocateChunkSize);
    } catch (e) {
      readRequest.errorSteps(e);
      return;
    }
    controller._pendingPullIntos.push(
      new PullIntoDescriptor(buffer, 0, autoAllocateChunkSize, 1, 1, "Uint8Array", "default"),
    );
  }
  readableStreamAddReadRequest(stream, readRequest);
  readableByteStreamControllerCallPullIfNeeded(controller);
}

/**
 * The spec's [[ReleaseSteps]] (nothing for default controllers).
 *
 * @param controller - The controller.
 */
function controllerReleaseSteps<R>(controller: ReadableStreamController<R>): void {
  if (!(controller instanceof ReadableByteStreamController)) {
    return;
  }
  if (controller._pendingPullIntos.length > 0) {
    const firstPendingPullInto = controller._pendingPullIntos.peek();
    firstPendingPullInto.readerType = "none";
    controller._pendingPullIntos.truncateToFirst();
  }
}

/**
 * Reset a byte controller's queue.
 *
 * @param controller - The controller.
 */
function resetByteQueue(controller: ReadableByteStreamController): void {
  controller._queue = new SimpleQueue<ByteQueueEntry>();
  controller._queueTotalSize = 0;
}

/**
 * The spec's SetUpReadableByteStreamControllerFromUnderlyingSource.
 *
 * @param stream - The stream.
 * @param source - The byte source.
 * @param highWaterMark - The high-water mark.
 */
function setUpReadableByteStreamControllerFromUnderlyingSource(
  stream: ReadableStream<Uint8Array>,
  source: UnderlyingSourceDict<Uint8Array>,
  highWaterMark: number,
): void {
  const controller = constructInternally(
    (): ReadableByteStreamController => new ReadableByteStreamController(),
  );
  const start = source.start;
  const startAlgorithm = (): unknown => (start === undefined ? undefined : start(controller));
  const pullAlgorithm = sourcePullAlgorithm(source.pull, controller);
  const cancelAlgorithm = sourceCancelAlgorithm(source.cancel);
  const autoAllocateChunkSize = source.autoAllocateChunkSize;
  if (autoAllocateChunkSize === 0) {
    throw new TypeError("autoAllocateChunkSize must be greater than 0");
  }
  setUpReadableByteStreamController(
    stream,
    controller,
    startAlgorithm,
    pullAlgorithm,
    cancelAlgorithm,
    highWaterMark,
    autoAllocateChunkSize,
  );
}

/**
 * The spec's SetUpReadableByteStreamController.
 *
 * @param stream - The stream.
 * @param controller - The controller.
 * @param startAlgorithm - Start steps.
 * @param pullAlgorithm - Pull steps.
 * @param cancelAlgorithm - Cancel steps.
 * @param highWaterMark - The high-water mark.
 * @param autoAllocateChunkSize - Buffer size for default reads, if any.
 */
function setUpReadableByteStreamController(
  stream: ReadableStream<Uint8Array>,
  controller: ReadableByteStreamController,
  startAlgorithm: () => unknown,
  pullAlgorithm: () => Promise<void>,
  cancelAlgorithm: (reason: unknown) => Promise<void>,
  highWaterMark: number,
  autoAllocateChunkSize: number | undefined,
): void {
  controller._stream = stream;
  controller._pullAgain = false;
  controller._pulling = false;
  controller._byobRequest = null;
  resetByteQueue(controller);
  controller._closeRequested = false;
  controller._started = false;
  controller._strategyHWM = highWaterMark;
  controller._pullAlgorithm = pullAlgorithm;
  controller._cancelAlgorithm = cancelAlgorithm;
  controller._autoAllocateChunkSize = autoAllocateChunkSize;
  controller._pendingPullIntos = new SimpleQueue<PullIntoDescriptor>();
  stream._controller = controller;

  const startResult = startAlgorithm();
  promiseFromResult(startResult).then(
    (): void => {
      controller._started = true;
      readableByteStreamControllerCallPullIfNeeded(controller);
    },
    (r: unknown): void => {
      readableByteStreamControllerError(controller, r);
    },
  );
}

/**
 * The spec's ReadableByteStreamControllerCallPullIfNeeded.
 *
 * @param controller - The controller.
 */
function readableByteStreamControllerCallPullIfNeeded(
  controller: ReadableByteStreamController,
): void {
  if (!readableByteStreamControllerShouldCallPull(controller)) {
    return;
  }
  if (controller._pulling) {
    controller._pullAgain = true;
    return;
  }
  controller._pulling = true;
  const pullPromise = (controller._pullAlgorithm as () => Promise<void>)();
  pullPromise.then(
    (): void => {
      controller._pulling = false;
      if (controller._pullAgain) {
        controller._pullAgain = false;
        readableByteStreamControllerCallPullIfNeeded(controller);
      }
    },
    (e: unknown): void => {
      readableByteStreamControllerError(controller, e);
    },
  );
}

/**
 * The spec's ReadableByteStreamControllerShouldCallPull.
 *
 * @param controller - The controller.
 * @returns Whether to pull.
 */
function readableByteStreamControllerShouldCallPull(
  controller: ReadableByteStreamController,
): boolean {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  if (stream._state !== "readable") {
    return false;
  }
  if (controller._closeRequested) {
    return false;
  }
  if (!controller._started) {
    return false;
  }
  if (readableStreamHasDefaultReader(stream) && readableStreamGetNumReadRequests(stream) > 0) {
    return true;
  }
  if (readableStreamHasBYOBReader(stream) && readableStreamGetNumReadIntoRequests(stream) > 0) {
    return true;
  }
  const desiredSize = readableByteStreamControllerGetDesiredSize(controller) as number;
  return desiredSize > 0;
}

/**
 * The spec's ReadableByteStreamControllerClearAlgorithms.
 *
 * @param controller - The controller.
 */
function readableByteStreamControllerClearAlgorithms(
  controller: ReadableByteStreamController,
): void {
  controller._pullAlgorithm = undefined;
  controller._cancelAlgorithm = undefined;
}

/**
 * The spec's ReadableByteStreamControllerClearPendingPullIntos.
 *
 * @param controller - The controller.
 */
function readableByteStreamControllerClearPendingPullIntos(
  controller: ReadableByteStreamController,
): void {
  readableByteStreamControllerInvalidateBYOBRequest(controller);
  controller._pendingPullIntos = new SimpleQueue<PullIntoDescriptor>();
}

/**
 * The spec's ReadableByteStreamControllerClose.
 *
 * @param controller - The controller.
 */
export function readableByteStreamControllerClose(controller: ReadableByteStreamController): void {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  if (controller._closeRequested || stream._state !== "readable") {
    return;
  }
  if (controller._queueTotalSize > 0) {
    controller._closeRequested = true;
    return;
  }
  if (controller._pendingPullIntos.length > 0) {
    const firstPendingPullInto = controller._pendingPullIntos.peek();
    if (firstPendingPullInto.bytesFilled % firstPendingPullInto.elementSize !== 0) {
      const e = new TypeError("Insufficient bytes to fill elements in the given buffer");
      readableByteStreamControllerError(controller, e);
      throw e;
    }
  }
  readableByteStreamControllerClearAlgorithms(controller);
  readableStreamClose(stream);
}

/**
 * The spec's ReadableByteStreamControllerCommitPullIntoDescriptor.
 *
 * @param stream - The stream.
 * @param pullIntoDescriptor - The descriptor.
 */
function readableByteStreamControllerCommitPullIntoDescriptor(
  stream: ReadableStream<Uint8Array>,
  pullIntoDescriptor: PullIntoDescriptor,
): void {
  let done = false;
  if (stream._state === "closed") {
    done = true;
  }
  const filledView = readableByteStreamControllerConvertPullIntoDescriptor(pullIntoDescriptor);
  if (pullIntoDescriptor.readerType === "default") {
    readableStreamFulfillReadRequest(stream, filledView as Uint8Array, done);
  } else {
    readableStreamFulfillReadIntoRequest(stream, filledView, done);
  }
}

/**
 * The spec's ReadableByteStreamControllerConvertPullIntoDescriptor.
 *
 * @param pullIntoDescriptor - The descriptor.
 * @returns The filled view.
 */
function readableByteStreamControllerConvertPullIntoDescriptor(
  pullIntoDescriptor: PullIntoDescriptor,
): ArrayBufferView {
  const bytesFilled = pullIntoDescriptor.bytesFilled;
  const elementSize = pullIntoDescriptor.elementSize;
  const buffer = transferArrayBuffer(pullIntoDescriptor.buffer);
  return constructView(
    pullIntoDescriptor.viewKind,
    buffer,
    pullIntoDescriptor.byteOffset,
    bytesFilled / elementSize,
  );
}

/**
 * The spec's ReadableByteStreamControllerEnqueue.
 *
 * @param controller - The controller.
 * @param chunk - The bytes.
 */
export function readableByteStreamControllerEnqueue(
  controller: ReadableByteStreamController,
  chunk: ArrayBufferView,
): void {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  if (controller._closeRequested || stream._state !== "readable") {
    return;
  }
  const buffer = viewBuffer(chunk);
  const byteOffset = chunk.byteOffset;
  const byteLength = chunk.byteLength;
  if (isDetachedBuffer(buffer)) {
    throw new TypeError("chunk's buffer is detached");
  }
  const transferredBuffer = transferArrayBuffer(buffer);

  if (controller._pendingPullIntos.length > 0) {
    const firstPendingPullInto = controller._pendingPullIntos.peek();
    if (isDetachedBuffer(firstPendingPullInto.buffer)) {
      throw new TypeError("The BYOB request's buffer has been detached");
    }
    readableByteStreamControllerInvalidateBYOBRequest(controller);
    firstPendingPullInto.buffer = transferArrayBuffer(firstPendingPullInto.buffer);
    if (firstPendingPullInto.readerType === "none") {
      readableByteStreamControllerEnqueueDetachedPullIntoToQueue(controller, firstPendingPullInto);
    }
  }

  if (readableStreamHasDefaultReader(stream)) {
    readableByteStreamControllerProcessReadRequestsUsingQueue(controller);
    if (readableStreamGetNumReadRequests(stream) === 0) {
      readableByteStreamControllerEnqueueChunkToQueue(
        controller,
        transferredBuffer,
        byteOffset,
        byteLength,
      );
    } else {
      if (controller._pendingPullIntos.length > 0) {
        readableByteStreamControllerShiftPendingPullInto(controller);
      }
      const transferredView = new Uint8Array(transferredBuffer, byteOffset, byteLength);
      readableStreamFulfillReadRequest(stream, transferredView, false);
    }
  } else if (readableStreamHasBYOBReader(stream)) {
    readableByteStreamControllerEnqueueChunkToQueue(
      controller,
      transferredBuffer,
      byteOffset,
      byteLength,
    );
    const filledPullIntos =
      readableByteStreamControllerProcessPullIntoDescriptorsUsingQueue(controller);
    for (const filledPullInto of filledPullIntos) {
      readableByteStreamControllerCommitPullIntoDescriptor(stream, filledPullInto);
    }
  } else {
    readableByteStreamControllerEnqueueChunkToQueue(
      controller,
      transferredBuffer,
      byteOffset,
      byteLength,
    );
  }
  readableByteStreamControllerCallPullIfNeeded(controller);
}

/**
 * The spec's ReadableByteStreamControllerEnqueueChunkToQueue.
 *
 * @param controller - The controller.
 * @param buffer - The buffer.
 * @param byteOffset - Offset.
 * @param byteLength - Length.
 */
function readableByteStreamControllerEnqueueChunkToQueue(
  controller: ReadableByteStreamController,
  buffer: ArrayBuffer,
  byteOffset: number,
  byteLength: number,
): void {
  controller._queue.push(new ByteQueueEntry(buffer, byteOffset, byteLength));
  controller._queueTotalSize += byteLength;
}

/**
 * The spec's ReadableByteStreamControllerEnqueueClonedChunkToQueue.
 *
 * @param controller - The controller.
 * @param buffer - The buffer.
 * @param byteOffset - Offset.
 * @param byteLength - Length.
 */
function readableByteStreamControllerEnqueueClonedChunkToQueue(
  controller: ReadableByteStreamController,
  buffer: ArrayBuffer,
  byteOffset: number,
  byteLength: number,
): void {
  let cloneResult: ArrayBuffer;
  try {
    cloneResult = cloneArrayBuffer(buffer, byteOffset, byteLength);
  } catch (e) {
    readableByteStreamControllerError(controller, e);
    throw e;
  }
  readableByteStreamControllerEnqueueChunkToQueue(controller, cloneResult, 0, byteLength);
}

/**
 * The spec's ReadableByteStreamControllerEnqueueDetachedPullIntoToQueue.
 *
 * @param controller - The controller.
 * @param pullIntoDescriptor - The descriptor.
 */
function readableByteStreamControllerEnqueueDetachedPullIntoToQueue(
  controller: ReadableByteStreamController,
  pullIntoDescriptor: PullIntoDescriptor,
): void {
  if (pullIntoDescriptor.bytesFilled > 0) {
    readableByteStreamControllerEnqueueClonedChunkToQueue(
      controller,
      pullIntoDescriptor.buffer,
      pullIntoDescriptor.byteOffset,
      pullIntoDescriptor.bytesFilled,
    );
  }
  readableByteStreamControllerShiftPendingPullInto(controller);
}

/**
 * The spec's ReadableByteStreamControllerError.
 *
 * @param controller - The controller.
 * @param e - The error.
 */
export function readableByteStreamControllerError(
  controller: ReadableByteStreamController,
  e: unknown,
): void {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  if (stream._state !== "readable") {
    return;
  }
  readableByteStreamControllerClearPendingPullIntos(controller);
  resetByteQueue(controller);
  readableByteStreamControllerClearAlgorithms(controller);
  readableStreamError(stream, e);
}

/**
 * The spec's ReadableByteStreamControllerFillHeadPullIntoDescriptor.
 *
 * @param controller - The controller.
 * @param size - Bytes added.
 * @param pullIntoDescriptor - The descriptor.
 */
function readableByteStreamControllerFillHeadPullIntoDescriptor(
  controller: ReadableByteStreamController,
  size: number,
  pullIntoDescriptor: PullIntoDescriptor,
): void {
  pullIntoDescriptor.bytesFilled += size;
}

/**
 * The spec's ReadableByteStreamControllerFillPullIntoDescriptorFromQueue.
 *
 * @param controller - The controller.
 * @param pullIntoDescriptor - The descriptor.
 * @returns Whether the descriptor reached its minimum fill.
 */
function readableByteStreamControllerFillPullIntoDescriptorFromQueue(
  controller: ReadableByteStreamController,
  pullIntoDescriptor: PullIntoDescriptor,
): boolean {
  const maxBytesToCopy = Math.min(
    controller._queueTotalSize,
    pullIntoDescriptor.byteLength - pullIntoDescriptor.bytesFilled,
  );
  const maxBytesFilled = pullIntoDescriptor.bytesFilled + maxBytesToCopy;
  let totalBytesToCopyRemaining = maxBytesToCopy;
  let ready = false;
  const remainderBytes = maxBytesFilled % pullIntoDescriptor.elementSize;
  const maxAlignedBytes = maxBytesFilled - remainderBytes;
  if (maxAlignedBytes >= pullIntoDescriptor.minimumFill) {
    totalBytesToCopyRemaining = maxAlignedBytes - pullIntoDescriptor.bytesFilled;
    ready = true;
  }

  // Copy from the head of the queue until enough bytes have been moved, consuming whole entries
  // and trimming a partially used one.
  const queue = controller._queue;
  while (totalBytesToCopyRemaining > 0) {
    const headOfQueue = queue.peek();
    const bytesToCopy = Math.min(totalBytesToCopyRemaining, headOfQueue.byteLength);
    const destStart = pullIntoDescriptor.byteOffset + pullIntoDescriptor.bytesFilled;
    copyDataBlockBytes(
      pullIntoDescriptor.buffer,
      destStart,
      headOfQueue.buffer,
      headOfQueue.byteOffset,
      bytesToCopy,
    );
    if (headOfQueue.byteLength === bytesToCopy) {
      queue.shift();
    } else {
      headOfQueue.byteOffset += bytesToCopy;
      headOfQueue.byteLength -= bytesToCopy;
    }
    controller._queueTotalSize -= bytesToCopy;
    readableByteStreamControllerFillHeadPullIntoDescriptor(
      controller,
      bytesToCopy,
      pullIntoDescriptor,
    );
    totalBytesToCopyRemaining -= bytesToCopy;
  }
  return ready;
}

/**
 * The spec's ReadableByteStreamControllerFillReadRequestFromQueue.
 *
 * @param controller - The controller.
 * @param readRequest - The request.
 */
function readableByteStreamControllerFillReadRequestFromQueue(
  controller: ReadableByteStreamController,
  readRequest: ReadRequest<Uint8Array>,
): void {
  const entry = controller._queue.shift();
  controller._queueTotalSize -= entry.byteLength;
  readableByteStreamControllerHandleQueueDrain(controller);
  const view = new Uint8Array(entry.buffer, entry.byteOffset, entry.byteLength);
  readRequest.chunkSteps(view);
}

/**
 * The spec's ReadableByteStreamControllerGetBYOBRequest.
 *
 * @param controller - The controller.
 * @returns The BYOB request, or null.
 */
export function readableByteStreamControllerGetBYOBRequest(
  controller: ReadableByteStreamController,
): ReadableStreamBYOBRequest | null {
  if (controller._byobRequest === null && controller._pendingPullIntos.length > 0) {
    const firstDescriptor = controller._pendingPullIntos.peek();
    const view = new Uint8Array(
      firstDescriptor.buffer,
      firstDescriptor.byteOffset + firstDescriptor.bytesFilled,
      firstDescriptor.byteLength - firstDescriptor.bytesFilled,
    );
    const byobRequest = constructInternally(
      (): ReadableStreamBYOBRequest => new ReadableStreamBYOBRequest(),
    );
    byobRequest._controller = controller;
    byobRequest._view = view;
    controller._byobRequest = byobRequest;
  }
  return controller._byobRequest;
}

/**
 * The spec's ReadableByteStreamControllerGetDesiredSize.
 *
 * @param controller - The controller.
 * @returns The desired size, or null if errored.
 */
function readableByteStreamControllerGetDesiredSize(
  controller: ReadableByteStreamController,
): number | null {
  const state = (controller._stream as ReadableStream<Uint8Array>)._state;
  if (state === "errored") {
    return null;
  }
  if (state === "closed") {
    return 0;
  }
  return controller._strategyHWM - controller._queueTotalSize;
}

/**
 * The spec's ReadableByteStreamControllerHandleQueueDrain.
 *
 * @param controller - The controller.
 */
function readableByteStreamControllerHandleQueueDrain(
  controller: ReadableByteStreamController,
): void {
  if (controller._queueTotalSize === 0 && controller._closeRequested) {
    readableByteStreamControllerClearAlgorithms(controller);
    readableStreamClose(controller._stream as ReadableStream<Uint8Array>);
  } else {
    readableByteStreamControllerCallPullIfNeeded(controller);
  }
}

/**
 * The spec's ReadableByteStreamControllerInvalidateBYOBRequest.
 *
 * @param controller - The controller.
 */
function readableByteStreamControllerInvalidateBYOBRequest(
  controller: ReadableByteStreamController,
): void {
  const byobRequest = controller._byobRequest;
  if (byobRequest === null) {
    return;
  }
  byobRequest._controller = undefined;
  byobRequest._view = null;
  controller._byobRequest = null;
}

/**
 * The spec's ReadableByteStreamControllerProcessPullIntoDescriptorsUsingQueue.
 *
 * @param controller - The controller.
 * @returns The descriptors that were filled.
 */
function readableByteStreamControllerProcessPullIntoDescriptorsUsingQueue(
  controller: ReadableByteStreamController,
): PullIntoDescriptor[] {
  const filledPullIntos: PullIntoDescriptor[] = [];
  while (controller._pendingPullIntos.length > 0) {
    if (controller._queueTotalSize === 0) {
      break;
    }
    const pullIntoDescriptor = controller._pendingPullIntos.peek();
    if (
      readableByteStreamControllerFillPullIntoDescriptorFromQueue(controller, pullIntoDescriptor)
    ) {
      readableByteStreamControllerShiftPendingPullInto(controller);
      filledPullIntos.push(pullIntoDescriptor);
    }
  }
  return filledPullIntos;
}

/**
 * The spec's ReadableByteStreamControllerProcessReadRequestsUsingQueue.
 *
 * @param controller - The controller.
 */
function readableByteStreamControllerProcessReadRequestsUsingQueue(
  controller: ReadableByteStreamController,
): void {
  const reader = (controller._stream as ReadableStream<Uint8Array>)
    ._reader as ReadableStreamDefaultReader<Uint8Array>;
  while (reader._readRequests.length > 0) {
    if (controller._queueTotalSize === 0) {
      return;
    }
    const readRequest = reader._readRequests.shift();
    readableByteStreamControllerFillReadRequestFromQueue(controller, readRequest);
  }
}

/**
 * The spec's ReadableByteStreamControllerPullInto.
 *
 * @param controller - The controller.
 * @param view - The caller's view.
 * @param min - Minimum element count.
 * @param readIntoRequest - The request.
 */
function readableByteStreamControllerPullInto(
  controller: ReadableByteStreamController,
  view: ArrayBufferView,
  min: number,
  readIntoRequest: ReadIntoRequest,
): void {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  const viewKind = viewKindOf(view);
  const elementSize = elementSizeOf(viewKind);
  const minimumFill = min * elementSize;
  const byteOffset = view.byteOffset;
  const byteLength = view.byteLength;

  let buffer: ArrayBuffer;
  try {
    buffer = transferArrayBuffer(viewBuffer(view));
  } catch (e) {
    readIntoRequest.errorSteps(e);
    return;
  }
  const pullIntoDescriptor = new PullIntoDescriptor(
    buffer,
    byteOffset,
    byteLength,
    minimumFill,
    elementSize,
    viewKind,
    "byob",
  );

  if (controller._pendingPullIntos.length > 0) {
    controller._pendingPullIntos.push(pullIntoDescriptor);
    readableStreamAddReadIntoRequest(stream, readIntoRequest);
    return;
  }
  if (stream._state === "closed") {
    const emptyView = constructView(
      viewKind,
      pullIntoDescriptor.buffer,
      pullIntoDescriptor.byteOffset,
      0,
    );
    readIntoRequest.closeSteps(emptyView);
    return;
  }
  if (controller._queueTotalSize > 0) {
    if (
      readableByteStreamControllerFillPullIntoDescriptorFromQueue(controller, pullIntoDescriptor)
    ) {
      const filledView = readableByteStreamControllerConvertPullIntoDescriptor(pullIntoDescriptor);
      readableByteStreamControllerHandleQueueDrain(controller);
      readIntoRequest.chunkSteps(filledView);
      return;
    }
    if (controller._closeRequested) {
      const e = new TypeError("Insufficient bytes to fill elements in the given buffer");
      readableByteStreamControllerError(controller, e);
      readIntoRequest.errorSteps(e);
      return;
    }
  }
  controller._pendingPullIntos.push(pullIntoDescriptor);
  readableStreamAddReadIntoRequest(stream, readIntoRequest);
  readableByteStreamControllerCallPullIfNeeded(controller);
}

/**
 * The spec's ReadableByteStreamControllerRespond.
 *
 * @param controller - The controller.
 * @param bytesWritten - The byte count.
 */
export function readableByteStreamControllerRespond(
  controller: ReadableByteStreamController,
  bytesWritten: number,
): void {
  const firstDescriptor = controller._pendingPullIntos.peek();
  const state = (controller._stream as ReadableStream<Uint8Array>)._state;
  if (state === "closed") {
    if (bytesWritten !== 0) {
      throw new TypeError("bytesWritten must be 0 when calling respond() on a closed stream");
    }
  } else {
    if (bytesWritten === 0) {
      throw new TypeError(
        "bytesWritten must be greater than 0 when calling respond() on a readable stream",
      );
    }
    if (firstDescriptor.bytesFilled + bytesWritten > firstDescriptor.byteLength) {
      throw new RangeError("bytesWritten out of range");
    }
  }
  firstDescriptor.buffer = transferArrayBuffer(firstDescriptor.buffer);
  readableByteStreamControllerRespondInternal(controller, bytesWritten);
}

/**
 * The spec's ReadableByteStreamControllerRespondInClosedState.
 *
 * @param controller - The controller.
 * @param firstDescriptor - The head descriptor.
 */
function readableByteStreamControllerRespondInClosedState(
  controller: ReadableByteStreamController,
  firstDescriptor: PullIntoDescriptor,
): void {
  if (firstDescriptor.readerType === "none") {
    readableByteStreamControllerShiftPendingPullInto(controller);
  }
  const stream = controller._stream as ReadableStream<Uint8Array>;
  if (readableStreamHasBYOBReader(stream)) {
    const filledPullIntos: PullIntoDescriptor[] = [];
    while (filledPullIntos.length < readableStreamGetNumReadIntoRequests(stream)) {
      filledPullIntos.push(readableByteStreamControllerShiftPendingPullInto(controller));
    }
    for (const filledPullInto of filledPullIntos) {
      readableByteStreamControllerCommitPullIntoDescriptor(stream, filledPullInto);
    }
  }
}

/**
 * The spec's ReadableByteStreamControllerRespondInReadableState.
 *
 * @param controller - The controller.
 * @param bytesWritten - The byte count.
 * @param pullIntoDescriptor - The head descriptor.
 */
function readableByteStreamControllerRespondInReadableState(
  controller: ReadableByteStreamController,
  bytesWritten: number,
  pullIntoDescriptor: PullIntoDescriptor,
): void {
  const stream = controller._stream as ReadableStream<Uint8Array>;
  readableByteStreamControllerFillHeadPullIntoDescriptor(
    controller,
    bytesWritten,
    pullIntoDescriptor,
  );
  if (pullIntoDescriptor.readerType === "none") {
    readableByteStreamControllerEnqueueDetachedPullIntoToQueue(controller, pullIntoDescriptor);
    const filledPullIntos =
      readableByteStreamControllerProcessPullIntoDescriptorsUsingQueue(controller);
    for (const filledPullInto of filledPullIntos) {
      readableByteStreamControllerCommitPullIntoDescriptor(stream, filledPullInto);
    }
    return;
  }
  if (pullIntoDescriptor.bytesFilled < pullIntoDescriptor.minimumFill) {
    return;
  }
  readableByteStreamControllerShiftPendingPullInto(controller);
  const remainderSize = pullIntoDescriptor.bytesFilled % pullIntoDescriptor.elementSize;
  if (remainderSize > 0) {
    const end = pullIntoDescriptor.byteOffset + pullIntoDescriptor.bytesFilled;
    readableByteStreamControllerEnqueueClonedChunkToQueue(
      controller,
      pullIntoDescriptor.buffer,
      end - remainderSize,
      remainderSize,
    );
  }
  pullIntoDescriptor.bytesFilled -= remainderSize;
  const filledPullIntos =
    readableByteStreamControllerProcessPullIntoDescriptorsUsingQueue(controller);
  readableByteStreamControllerCommitPullIntoDescriptor(stream, pullIntoDescriptor);
  for (const filledPullInto of filledPullIntos) {
    readableByteStreamControllerCommitPullIntoDescriptor(stream, filledPullInto);
  }
}

/**
 * The spec's ReadableByteStreamControllerRespondInternal.
 *
 * @param controller - The controller.
 * @param bytesWritten - The byte count.
 */
function readableByteStreamControllerRespondInternal(
  controller: ReadableByteStreamController,
  bytesWritten: number,
): void {
  const firstDescriptor = controller._pendingPullIntos.peek();
  readableByteStreamControllerInvalidateBYOBRequest(controller);
  const state = (controller._stream as ReadableStream<Uint8Array>)._state;
  if (state === "closed") {
    readableByteStreamControllerRespondInClosedState(controller, firstDescriptor);
  } else {
    readableByteStreamControllerRespondInReadableState(controller, bytesWritten, firstDescriptor);
  }
  readableByteStreamControllerCallPullIfNeeded(controller);
}

/**
 * The spec's ReadableByteStreamControllerRespondWithNewView.
 *
 * @param controller - The controller.
 * @param view - The new view.
 */
export function readableByteStreamControllerRespondWithNewView(
  controller: ReadableByteStreamController,
  view: ArrayBufferView,
): void {
  const firstDescriptor = controller._pendingPullIntos.peek();
  const state = (controller._stream as ReadableStream<Uint8Array>)._state;
  if (state === "closed") {
    if (view.byteLength !== 0) {
      throw new TypeError(
        "The view's length must be 0 when calling respondWithNewView() on a closed stream",
      );
    }
  } else if (view.byteLength === 0) {
    throw new TypeError(
      "The view's length must be greater than 0 when calling respondWithNewView() on a readable stream",
    );
  }
  if (firstDescriptor.byteOffset + firstDescriptor.bytesFilled !== view.byteOffset) {
    throw new RangeError("The region specified by view does not match byobRequest");
  }
  if (firstDescriptor.bufferByteLength !== viewBuffer(view).byteLength) {
    throw new RangeError("The buffer of view has different capacity than byobRequest");
  }
  if (firstDescriptor.bytesFilled + view.byteLength > firstDescriptor.byteLength) {
    throw new RangeError("The region specified by view is larger than byobRequest");
  }
  const viewByteLength = view.byteLength;
  firstDescriptor.buffer = transferArrayBuffer(viewBuffer(view));
  readableByteStreamControllerRespondInternal(controller, viewByteLength);
}

/**
 * The spec's ReadableByteStreamControllerShiftPendingPullInto.
 *
 * @param controller - The controller.
 * @returns The removed descriptor.
 */
function readableByteStreamControllerShiftPendingPullInto(
  controller: ReadableByteStreamController,
): PullIntoDescriptor {
  return controller._pendingPullIntos.shift();
}

// ---------------------------------------------------------------------------------------------
// Tee
// ---------------------------------------------------------------------------------------------

/**
 * The spec's ReadableStreamTee.
 *
 * @param stream - The stream.
 * @returns The two branches.
 */
function readableStreamTee<R>(stream: ReadableStream<R>): [ReadableStream<R>, ReadableStream<R>] {
  if (stream._controller instanceof ReadableByteStreamController) {
    const branches = readableByteStreamTee(asByteStream(stream));
    return [branches[0] as ReadableStream<R>, branches[1] as ReadableStream<R>];
  }
  return readableStreamDefaultTee(stream);
}

/**
 * The reason for cancelling a teed stream from both branches: an array of the branches' reasons.
 *
 * @param reason1 - Branch 1's reason.
 * @param reason2 - Branch 2's reason.
 * @returns Both reasons.
 */
function compositeReason(reason1: unknown, reason2: unknown): unknown[] {
  return [reason1, reason2];
}

/**
 * The spec's ReadableStreamDefaultTee with cloneForBranch2 false, as `tee()` uses it.
 *
 * @param stream - The stream.
 * @returns The two branches.
 */
function readableStreamDefaultTee<R>(
  stream: ReadableStream<R>,
): [ReadableStream<R>, ReadableStream<R>] {
  const reader = acquireReadableStreamDefaultReader(stream);
  let reading = false;
  let readAgain = false;
  let canceled1 = false;
  let canceled2 = false;
  let reason1: unknown = undefined;
  let reason2: unknown = undefined;
  let branch1: ReadableStream<R> | undefined = undefined;
  let branch2: ReadableStream<R> | undefined = undefined;
  const cancelPromise = new StreamPromise<void>();

  const controller1 = (): ReadableStreamDefaultController<R> =>
    (branch1 as ReadableStream<R>)._controller as ReadableStreamDefaultController<R>;
  const controller2 = (): ReadableStreamDefaultController<R> =>
    (branch2 as ReadableStream<R>)._controller as ReadableStreamDefaultController<R>;

  const pullAlgorithm = (): Promise<void> => {
    if (reading) {
      readAgain = true;
      return resolvedVoid();
    }
    reading = true;
    const readRequest = new CallbackReadRequest<R>(
      (chunk: R): void => {
        // Deliver in a microtask so a close or error discovered synchronously wins the race.
        queueMicrotaskSteps((): void => {
          readAgain = false;
          if (!canceled1) {
            readableStreamDefaultControllerEnqueue(controller1(), chunk);
          }
          if (!canceled2) {
            readableStreamDefaultControllerEnqueue(controller2(), chunk);
          }
          reading = false;
          if (readAgain) {
            pullAlgorithm();
          }
        });
      },
      (): void => {
        reading = false;
        if (!canceled1) {
          readableStreamDefaultControllerClose(controller1());
        }
        if (!canceled2) {
          readableStreamDefaultControllerClose(controller2());
        }
        if (!canceled1 || !canceled2) {
          cancelPromise.resolve(undefined);
        }
      },
      (): void => {
        reading = false;
      },
    );
    readableStreamDefaultReaderRead(reader, readRequest);
    return resolvedVoid();
  };

  const resolveCancelPromiseWith = (result: Promise<void>): void => {
    result.then(
      (): void => cancelPromise.resolve(undefined),
      (e: unknown): void => cancelPromise.reject(e),
    );
  };

  const cancel1Algorithm = (reason: unknown): Promise<void> => {
    canceled1 = true;
    reason1 = reason;
    if (canceled2) {
      resolveCancelPromiseWith(readableStreamCancel(stream, compositeReason(reason1, reason2)));
    }
    return cancelPromise.promise;
  };
  const cancel2Algorithm = (reason: unknown): Promise<void> => {
    canceled2 = true;
    reason2 = reason;
    if (canceled1) {
      resolveCancelPromiseWith(readableStreamCancel(stream, compositeReason(reason1, reason2)));
    }
    return cancelPromise.promise;
  };

  branch1 = createReadableStream<R>(noStart, pullAlgorithm, cancel1Algorithm, 1, sizeOne);
  branch2 = createReadableStream<R>(noStart, pullAlgorithm, cancel2Algorithm, 1, sizeOne);

  reader._closedPromise.promise.then(undefined, (r: unknown): void => {
    readableStreamDefaultControllerError(controller1(), r);
    readableStreamDefaultControllerError(controller2(), r);
    if (!canceled1 || !canceled2) {
      cancelPromise.resolve(undefined);
    }
  });
  return [branch1, branch2];
}

/**
 * The spec's CloneAsUint8Array.
 *
 * @param view - The view.
 * @returns A copy of its bytes.
 */
function cloneAsUint8Array(view: ArrayBufferView): Uint8Array {
  const buffer = cloneArrayBuffer(viewBuffer(view), view.byteOffset, view.byteLength);
  return new Uint8Array(buffer);
}

/**
 * The spec's ReadableByteStreamTee.
 *
 * @param stream - The byte stream.
 * @returns The two branches.
 */
function readableByteStreamTee(
  stream: ReadableStream<Uint8Array>,
): [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>] {
  let reader: ReadableStreamReader<Uint8Array> = acquireReadableStreamDefaultReader(stream);
  let reading = false;
  let readAgainForBranch1 = false;
  let readAgainForBranch2 = false;
  let canceled1 = false;
  let canceled2 = false;
  let reason1: unknown = undefined;
  let reason2: unknown = undefined;
  let branch1: ReadableStream<Uint8Array> | undefined = undefined;
  let branch2: ReadableStream<Uint8Array> | undefined = undefined;
  const cancelPromise = new StreamPromise<void>();

  const controller1 = (): ReadableByteStreamController =>
    (branch1 as ReadableStream<Uint8Array>)._controller as ReadableByteStreamController;
  const controller2 = (): ReadableByteStreamController =>
    (branch2 as ReadableStream<Uint8Array>)._controller as ReadableByteStreamController;

  const resolveCancelPromiseWith = (result: Promise<void>): void => {
    result.then(
      (): void => cancelPromise.resolve(undefined),
      (e: unknown): void => cancelPromise.reject(e),
    );
  };

  const forwardReaderError = (thisReader: ReadableStreamReader<Uint8Array>): void => {
    thisReader._closedPromise.promise.then(undefined, (r: unknown): void => {
      if (thisReader !== reader) {
        return;
      }
      readableByteStreamControllerError(controller1(), r);
      readableByteStreamControllerError(controller2(), r);
      if (!canceled1 || !canceled2) {
        cancelPromise.resolve(undefined);
      }
    });
  };

  // Both pull algorithms are declared up front, since each read's steps may call either.
  let pull1Algorithm = (): Promise<void> => resolvedVoid();
  let pull2Algorithm = (): Promise<void> => resolvedVoid();

  const pullWithDefaultReader = (): void => {
    if (reader instanceof ReadableStreamBYOBReader) {
      readableStreamBYOBReaderRelease(reader);
      reader = acquireReadableStreamDefaultReader(stream);
      forwardReaderError(reader);
    }
    const readRequest = new CallbackReadRequest<Uint8Array>(
      (chunk: Uint8Array): void => {
        queueMicrotaskSteps((): void => {
          readAgainForBranch1 = false;
          readAgainForBranch2 = false;
          const chunk1 = chunk;
          let chunk2 = chunk;
          if (!canceled1 && !canceled2) {
            try {
              chunk2 = cloneAsUint8Array(chunk);
            } catch (e) {
              readableByteStreamControllerError(controller1(), e);
              readableByteStreamControllerError(controller2(), e);
              resolveCancelPromiseWith(readableStreamCancel(stream, e));
              return;
            }
          }
          if (!canceled1) {
            readableByteStreamControllerEnqueue(controller1(), chunk1);
          }
          if (!canceled2) {
            readableByteStreamControllerEnqueue(controller2(), chunk2);
          }
          reading = false;
          if (readAgainForBranch1) {
            pull1Algorithm();
          } else if (readAgainForBranch2) {
            pull2Algorithm();
          }
        });
      },
      (): void => {
        reading = false;
        if (!canceled1) {
          readableByteStreamControllerClose(controller1());
        }
        if (!canceled2) {
          readableByteStreamControllerClose(controller2());
        }
        if (controller1()._pendingPullIntos.length > 0) {
          readableByteStreamControllerRespond(controller1(), 0);
        }
        if (controller2()._pendingPullIntos.length > 0) {
          readableByteStreamControllerRespond(controller2(), 0);
        }
        if (!canceled1 || !canceled2) {
          cancelPromise.resolve(undefined);
        }
      },
      (): void => {
        reading = false;
      },
    );
    readableStreamDefaultReaderRead(reader, readRequest);
  };

  const pullWithBYOBReader = (view: ArrayBufferView, forBranch2: boolean): void => {
    if (reader instanceof ReadableStreamDefaultReader) {
      readableStreamDefaultReaderRelease(reader);
      reader = acquireReadableStreamBYOBReader(stream);
      forwardReaderError(reader);
    }
    const byobController = (): ReadableByteStreamController =>
      forBranch2 ? controller2() : controller1();
    const otherController = (): ReadableByteStreamController =>
      forBranch2 ? controller1() : controller2();
    const readIntoRequest = new ReadIntoRequest(
      (chunk: ArrayBufferView): void => {
        queueMicrotaskSteps((): void => {
          readAgainForBranch1 = false;
          readAgainForBranch2 = false;
          const byobCanceled = forBranch2 ? canceled2 : canceled1;
          const otherCanceled = forBranch2 ? canceled1 : canceled2;
          if (!otherCanceled) {
            let clonedChunk: Uint8Array;
            try {
              clonedChunk = cloneAsUint8Array(chunk);
            } catch (e) {
              readableByteStreamControllerError(byobController(), e);
              readableByteStreamControllerError(otherController(), e);
              resolveCancelPromiseWith(readableStreamCancel(stream, e));
              return;
            }
            if (!byobCanceled) {
              readableByteStreamControllerRespondWithNewView(byobController(), chunk);
            }
            readableByteStreamControllerEnqueue(otherController(), clonedChunk);
          } else if (!byobCanceled) {
            readableByteStreamControllerRespondWithNewView(byobController(), chunk);
          }
          reading = false;
          if (readAgainForBranch1) {
            pull1Algorithm();
          } else if (readAgainForBranch2) {
            pull2Algorithm();
          }
        });
      },
      (chunk: ArrayBufferView | undefined): void => {
        reading = false;
        const byobCanceled = forBranch2 ? canceled2 : canceled1;
        const otherCanceled = forBranch2 ? canceled1 : canceled2;
        if (!byobCanceled) {
          readableByteStreamControllerClose(byobController());
        }
        if (!otherCanceled) {
          readableByteStreamControllerClose(otherController());
        }
        if (chunk !== undefined) {
          if (!byobCanceled) {
            readableByteStreamControllerRespondWithNewView(byobController(), chunk);
          }
          if (!otherCanceled && otherController()._pendingPullIntos.length > 0) {
            readableByteStreamControllerRespond(otherController(), 0);
          }
        }
        if (!byobCanceled || !otherCanceled) {
          cancelPromise.resolve(undefined);
        }
      },
      (): void => {
        reading = false;
      },
    );
    readableStreamBYOBReaderRead(reader, view, 1, readIntoRequest);
  };

  pull1Algorithm = (): Promise<void> => {
    if (reading) {
      readAgainForBranch1 = true;
      return resolvedVoid();
    }
    reading = true;
    const byobRequest = readableByteStreamControllerGetBYOBRequest(controller1());
    if (byobRequest === null) {
      pullWithDefaultReader();
    } else {
      pullWithBYOBReader(byobRequest._view as Uint8Array, false);
    }
    return resolvedVoid();
  };

  pull2Algorithm = (): Promise<void> => {
    if (reading) {
      readAgainForBranch2 = true;
      return resolvedVoid();
    }
    reading = true;
    const byobRequest = readableByteStreamControllerGetBYOBRequest(controller2());
    if (byobRequest === null) {
      pullWithDefaultReader();
    } else {
      pullWithBYOBReader(byobRequest._view as Uint8Array, true);
    }
    return resolvedVoid();
  };

  const cancel1Algorithm = (reason: unknown): Promise<void> => {
    canceled1 = true;
    reason1 = reason;
    if (canceled2) {
      resolveCancelPromiseWith(readableStreamCancel(stream, compositeReason(reason1, reason2)));
    }
    return cancelPromise.promise;
  };
  const cancel2Algorithm = (reason: unknown): Promise<void> => {
    canceled2 = true;
    reason2 = reason;
    if (canceled1) {
      resolveCancelPromiseWith(readableStreamCancel(stream, compositeReason(reason1, reason2)));
    }
    return cancelPromise.promise;
  };

  branch1 = createReadableByteStream(
    noStart,
    (): Promise<void> => pull1Algorithm(),
    cancel1Algorithm,
  );
  branch2 = createReadableByteStream(
    noStart,
    (): Promise<void> => pull2Algorithm(),
    cancel2Algorithm,
  );
  forwardReaderError(reader);
  return [branch1, branch2];
}
