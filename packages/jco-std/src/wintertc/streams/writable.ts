/**
 * Writable streams (Streams § 5): `WritableStream`, `WritableStreamDefaultWriter` and
 * `WritableStreamDefaultController`.
 *
 * Spec deviations:
 * - Brand checks test `instanceof` plus an own internal field, not a true internal slot.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import { AbortController } from "../abort.js";
import type { AbortSignal } from "../abort.js";
import {
  SimpleQueue,
  StreamPromise,
  ValueWithSize,
  assertInternalConstruction,
  constructInternally,
  extractHighWaterMark,
  isInternalConstruction,
  isNonNegativeNumber,
  promiseFromResult,
  rejectedPromise,
  rejectedStreamPromise,
  resolvedStreamPromise,
  resolvedVoid,
} from "./internal.js";
import { convertQueuingStrategy, extractSizeAlgorithm } from "./queuing-strategy.js";
import type { QueuingStrategy } from "./queuing-strategy.js";

/**
 * The `UnderlyingSink` dictionary. Each callback is called with the dictionary object as `this`.
 */
export interface UnderlyingSink<W = unknown> {
  /**
   * Called when the producer aborts the stream.
   *
   * @param reason - The abort reason.
   */
  abort?(reason?: unknown): void | PromiseLike<void>;

  /** Called after every chunk is written, when the producer closes the stream. */
  close?(): void | PromiseLike<void>;

  /**
   * Called once, when the stream is created.
   *
   * @param controller - The stream's controller.
   */
  start?(controller: WritableStreamDefaultController): unknown;

  /** Reserved by the spec; must be undefined. */
  type?: undefined;

  /**
   * Called for each chunk written.
   *
   * @param chunk - The chunk.
   * @param controller - The stream's controller.
   */
  write?(chunk: W, controller: WritableStreamDefaultController): void | PromiseLike<void>;
}

/** The state of a writable stream. */
export type WritableStreamState = "writable" | "closed" | "erroring" | "errored";

/** The spec's pending abort request. */
class PendingAbortRequest {
  readonly promise: StreamPromise<void>;
  readonly reason: unknown;
  readonly wasAlreadyErroring: boolean;

  constructor(promise: StreamPromise<void>, reason: unknown, wasAlreadyErroring: boolean) {
    this.promise = promise;
    this.reason = reason;
    this.wasAlreadyErroring = wasAlreadyErroring;
  }
}

/** A writable stream of chunks of type `W`. */
export class WritableStream<W = unknown> {
  /** @internal */
  _state: WritableStreamState = "writable";
  /** @internal */
  _storedError: unknown = undefined;
  /** @internal */
  _writer: WritableStreamDefaultWriter<W> | undefined = undefined;
  /** @internal */
  _controller: WritableStreamDefaultController | undefined = undefined;
  /** @internal */
  _inFlightWriteRequest: StreamPromise<void> | undefined = undefined;
  /** @internal */
  _closeRequest: StreamPromise<void> | undefined = undefined;
  /** @internal */
  _inFlightCloseRequest: StreamPromise<void> | undefined = undefined;
  /** @internal */
  _pendingAbortRequest: PendingAbortRequest | undefined = undefined;
  /** @internal */
  _writeRequests: SimpleQueue<StreamPromise<void>> = new SimpleQueue<StreamPromise<void>>();
  /** @internal */
  _backpressure: boolean = false;

  /**
   * Create a writable stream.
   *
   * @param underlyingSink - Where chunks go.
   * @param strategy - The queuing strategy.
   */
  constructor(underlyingSink?: UnderlyingSink<W>, strategy?: QueuingStrategy<W>) {
    if (isInternalConstruction()) {
      return;
    }
    if (underlyingSink === null) {
      throw new TypeError("underlyingSink must be an object");
    }
    // WebIDL converts the strategy argument first; the sink's members are read in the body.
    const strategyDict = convertQueuingStrategy(strategy);
    const sinkDict = convertUnderlyingSink(underlyingSink);
    if (sinkDict.hasType) {
      throw new RangeError("Invalid type is specified");
    }
    const sizeAlgorithm = extractSizeAlgorithm(strategyDict);
    const highWaterMark = extractHighWaterMark(strategyDict.highWaterMark, 1);
    setUpWritableStreamDefaultControllerFromUnderlyingSink(
      this,
      sinkDict,
      highWaterMark,
      sizeAlgorithm,
    );
  }

  /** Whether a writer is attached. */
  get locked(): boolean {
    if (!isWritableStream(this)) {
      throw new TypeError("Illegal invocation");
    }
    return isWritableStreamLocked(this);
  }

  /**
   * Abort the stream, discarding queued chunks.
   *
   * @param reason - The reason, passed to the sink.
   * @returns A promise that settles once the sink has handled it.
   */
  abort(reason?: unknown): Promise<void> {
    if (!isWritableStream(this)) {
      return rejectedPromise(new TypeError("Illegal invocation"));
    }
    if (isWritableStreamLocked(this)) {
      return rejectedPromise(new TypeError("Cannot abort a locked stream"));
    }
    return writableStreamAbort(this, reason);
  }

  /**
   * Close the stream after queued chunks are written.
   *
   * @returns A promise that settles once the sink has closed.
   */
  close(): Promise<void> {
    if (!isWritableStream(this)) {
      return rejectedPromise(new TypeError("Illegal invocation"));
    }
    if (isWritableStreamLocked(this)) {
      return rejectedPromise(new TypeError("Cannot close a locked stream"));
    }
    if (writableStreamCloseQueuedOrInFlight(this)) {
      return rejectedPromise(new TypeError("The stream is already closing"));
    }
    return writableStreamClose(this);
  }

  /**
   * Lock the stream to a new writer.
   *
   * @returns The writer.
   */
  getWriter(): WritableStreamDefaultWriter<W> {
    return new WritableStreamDefaultWriter<W>(this);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "WritableStream";
  }
}

/**
 * The spec's CreateWritableStream.
 *
 * @param startAlgorithm - Start steps.
 * @param writeAlgorithm - Write steps.
 * @param closeAlgorithm - Close steps.
 * @param abortAlgorithm - Abort steps.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 * @returns The stream.
 */
export function createWritableStream<W>(
  startAlgorithm: () => Promise<void>,
  writeAlgorithm: (chunk: W) => Promise<void>,
  closeAlgorithm: () => Promise<void>,
  abortAlgorithm: (reason: unknown) => Promise<void>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: W) => number,
): WritableStream<W> {
  const stream = constructInternally((): WritableStream<W> => new WritableStream<W>());
  const controller = constructInternally(
    (): WritableStreamDefaultController => new WritableStreamDefaultController(),
  );
  setUpWritableStreamDefaultController(
    stream,
    controller,
    startAlgorithm,
    writeAlgorithm,
    closeAlgorithm,
    abortAlgorithm,
    highWaterMark,
    sizeAlgorithm,
  );
  return stream;
}

/**
 * The brand check: whether `value` is a real `WritableStream`.
 *
 * @param value - The value.
 * @returns Whether it is a stream.
 */
export function isWritableStream<W>(value: WritableStream<W>): boolean {
  return value instanceof WritableStream && value._state !== undefined;
}

/**
 * The spec's IsWritableStreamLocked.
 *
 * @param stream - The stream.
 * @returns Whether a writer is attached.
 */
export function isWritableStreamLocked<W>(stream: WritableStream<W>): boolean {
  return stream._writer !== undefined;
}

/**
 * The spec's WritableStreamAbort.
 *
 * @param stream - The stream.
 * @param reason - The reason.
 * @returns A promise for completion.
 */
export function writableStreamAbort<W>(stream: WritableStream<W>, reason: unknown): Promise<void> {
  if (stream._state === "closed" || stream._state === "errored") {
    return resolvedVoid();
  }
  (stream._controller as WritableStreamDefaultController)._abortController.abort(reason);
  const state = stream._state as WritableStreamState;
  if (state === "closed" || state === "errored") {
    return resolvedVoid();
  }
  if (stream._pendingAbortRequest !== undefined) {
    return stream._pendingAbortRequest.promise.promise;
  }
  let wasAlreadyErroring = false;
  let abortReason: unknown = reason;
  if (state === "erroring") {
    wasAlreadyErroring = true;
    abortReason = undefined;
  }
  const promise = new StreamPromise<void>();
  stream._pendingAbortRequest = new PendingAbortRequest(promise, abortReason, wasAlreadyErroring);
  if (!wasAlreadyErroring) {
    writableStreamStartErroring(stream, abortReason);
  }
  return promise.promise;
}

/**
 * The spec's WritableStreamClose.
 *
 * @param stream - The stream.
 * @returns A promise for completion.
 */
export function writableStreamClose<W>(stream: WritableStream<W>): Promise<void> {
  const state = stream._state;
  if (state === "closed" || state === "errored") {
    return rejectedPromise(new TypeError("The stream is closed or errored"));
  }
  const promise = new StreamPromise<void>();
  stream._closeRequest = promise;
  const writer = stream._writer;
  if (writer !== undefined && stream._backpressure && state === "writable") {
    writer._readyPromise.resolve(undefined);
  }
  writableStreamDefaultControllerClose(stream._controller as WritableStreamDefaultController);
  return promise.promise;
}

/**
 * The spec's WritableStreamAddWriteRequest.
 *
 * @param stream - The stream.
 * @returns The request's promise.
 */
function writableStreamAddWriteRequest<W>(stream: WritableStream<W>): Promise<void> {
  const promise = new StreamPromise<void>();
  stream._writeRequests.push(promise);
  return promise.promise;
}

/**
 * The spec's WritableStreamCloseQueuedOrInFlight.
 *
 * @param stream - The stream.
 * @returns Whether a close is queued or running.
 */
export function writableStreamCloseQueuedOrInFlight<W>(stream: WritableStream<W>): boolean {
  return stream._closeRequest !== undefined || stream._inFlightCloseRequest !== undefined;
}

/**
 * The spec's WritableStreamDealWithRejection.
 *
 * @param stream - The stream.
 * @param error - The error.
 */
function writableStreamDealWithRejection<W>(stream: WritableStream<W>, error: unknown): void {
  if (stream._state === "writable") {
    writableStreamStartErroring(stream, error);
    return;
  }
  writableStreamFinishErroring(stream);
}

/**
 * The spec's WritableStreamFinishErroring.
 *
 * @param stream - The stream.
 */
function writableStreamFinishErroring<W>(stream: WritableStream<W>): void {
  stream._state = "errored";
  const errorController = stream._controller as WritableStreamDefaultController;
  errorController._queue = new SimpleQueue<WriteQueueEntry>();
  errorController._queueTotalSize = 0;
  const storedError = stream._storedError;
  const writeRequests = stream._writeRequests.drain();
  for (const writeRequest of writeRequests) {
    writeRequest.reject(storedError);
  }
  if (stream._pendingAbortRequest === undefined) {
    writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
    return;
  }
  const abortRequest = stream._pendingAbortRequest;
  stream._pendingAbortRequest = undefined;
  if (abortRequest.wasAlreadyErroring) {
    abortRequest.promise.reject(storedError);
    writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
    return;
  }
  const controller = stream._controller as WritableStreamDefaultController;
  const promise = (controller._abortAlgorithm as (reason: unknown) => Promise<void>)(
    abortRequest.reason,
  );
  writableStreamDefaultControllerClearAlgorithms(controller);
  promise.then(
    (): void => {
      abortRequest.promise.resolve(undefined);
      writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
    },
    (reason: unknown): void => {
      abortRequest.promise.reject(reason);
      writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
    },
  );
}

/**
 * The spec's WritableStreamFinishInFlightClose.
 *
 * @param stream - The stream.
 */
function writableStreamFinishInFlightClose<W>(stream: WritableStream<W>): void {
  (stream._inFlightCloseRequest as StreamPromise<void>).resolve(undefined);
  stream._inFlightCloseRequest = undefined;
  if (stream._state === "erroring") {
    stream._storedError = undefined;
    if (stream._pendingAbortRequest !== undefined) {
      stream._pendingAbortRequest.promise.resolve(undefined);
      stream._pendingAbortRequest = undefined;
    }
  }
  stream._state = "closed";
  const writer = stream._writer;
  if (writer !== undefined) {
    writer._closedPromise.resolve(undefined);
  }
}

/**
 * The spec's WritableStreamFinishInFlightCloseWithError.
 *
 * @param stream - The stream.
 * @param error - The error.
 */
function writableStreamFinishInFlightCloseWithError<W>(
  stream: WritableStream<W>,
  error: unknown,
): void {
  (stream._inFlightCloseRequest as StreamPromise<void>).reject(error);
  stream._inFlightCloseRequest = undefined;
  if (stream._pendingAbortRequest !== undefined) {
    stream._pendingAbortRequest.promise.reject(error);
    stream._pendingAbortRequest = undefined;
  }
  writableStreamDealWithRejection(stream, error);
}

/**
 * The spec's WritableStreamFinishInFlightWrite.
 *
 * @param stream - The stream.
 */
function writableStreamFinishInFlightWrite<W>(stream: WritableStream<W>): void {
  (stream._inFlightWriteRequest as StreamPromise<void>).resolve(undefined);
  stream._inFlightWriteRequest = undefined;
}

/**
 * The spec's WritableStreamFinishInFlightWriteWithError.
 *
 * @param stream - The stream.
 * @param error - The error.
 */
function writableStreamFinishInFlightWriteWithError<W>(
  stream: WritableStream<W>,
  error: unknown,
): void {
  (stream._inFlightWriteRequest as StreamPromise<void>).reject(error);
  stream._inFlightWriteRequest = undefined;
  writableStreamDealWithRejection(stream, error);
}

/**
 * The spec's WritableStreamHasOperationMarkedInFlight.
 *
 * @param stream - The stream.
 * @returns Whether a write or close is in flight.
 */
function writableStreamHasOperationMarkedInFlight<W>(stream: WritableStream<W>): boolean {
  return stream._inFlightWriteRequest !== undefined || stream._inFlightCloseRequest !== undefined;
}

/**
 * The spec's WritableStreamMarkCloseRequestInFlight.
 *
 * @param stream - The stream.
 */
function writableStreamMarkCloseRequestInFlight<W>(stream: WritableStream<W>): void {
  stream._inFlightCloseRequest = stream._closeRequest;
  stream._closeRequest = undefined;
}

/**
 * The spec's WritableStreamMarkFirstWriteRequestInFlight.
 *
 * @param stream - The stream.
 */
function writableStreamMarkFirstWriteRequestInFlight<W>(stream: WritableStream<W>): void {
  stream._inFlightWriteRequest = stream._writeRequests.shift();
}

/**
 * The spec's WritableStreamRejectCloseAndClosedPromiseIfNeeded.
 *
 * @param stream - The stream.
 */
function writableStreamRejectCloseAndClosedPromiseIfNeeded<W>(stream: WritableStream<W>): void {
  const storedError = stream._storedError;
  if (stream._closeRequest !== undefined) {
    stream._closeRequest.reject(storedError);
    stream._closeRequest = undefined;
  }
  const writer = stream._writer;
  if (writer !== undefined) {
    writer._closedPromise.reject(storedError);
    writer._closedPromise.markHandled();
  }
}

/**
 * The spec's WritableStreamStartErroring.
 *
 * @param stream - The stream.
 * @param reason - The error.
 */
function writableStreamStartErroring<W>(stream: WritableStream<W>, reason: unknown): void {
  const controller = stream._controller as WritableStreamDefaultController;
  stream._state = "erroring";
  stream._storedError = reason;
  const writer = stream._writer;
  if (writer !== undefined) {
    writableStreamDefaultWriterEnsureReadyPromiseRejected(writer, reason);
  }
  if (!writableStreamHasOperationMarkedInFlight(stream) && controller._started) {
    writableStreamFinishErroring(stream);
  }
}

/**
 * The spec's WritableStreamUpdateBackpressure.
 *
 * @param stream - The stream.
 * @param backpressure - The new backpressure.
 */
function writableStreamUpdateBackpressure<W>(
  stream: WritableStream<W>,
  backpressure: boolean,
): void {
  const writer = stream._writer;
  if (writer !== undefined && backpressure !== stream._backpressure) {
    if (backpressure) {
      writer._readyPromise = new StreamPromise<void>();
    } else {
      writer._readyPromise.resolve(undefined);
    }
  }
  stream._backpressure = backpressure;
}

/** Writes to a writable stream while holding its lock. */
export class WritableStreamDefaultWriter<W = unknown> {
  /** @internal */
  _stream: WritableStream<W> | undefined = undefined;
  /** @internal */
  _closedPromise: StreamPromise<void> = new StreamPromise<void>();
  /** @internal */
  _readyPromise: StreamPromise<void> = new StreamPromise<void>();

  /**
   * Lock `stream` to a new writer.
   *
   * @param stream - The stream.
   */
  constructor(stream: WritableStream<W>) {
    if (!isWritableStream(stream)) {
      throw new TypeError("Argument must be a WritableStream");
    }
    setUpWritableStreamDefaultWriter(this, stream);
  }

  /** A promise that fulfils when the stream closes, or rejects if it errors or the lock is released. */
  get closed(): Promise<void> {
    return this._closedPromise.promise;
  }

  /** How much more the stream wants, or null if it is erroring or errored. */
  get desiredSize(): number | null {
    if (this._stream === undefined) {
      throw new TypeError("The writer has been released");
    }
    return writableStreamDefaultWriterGetDesiredSize(this);
  }

  /** A promise that fulfils when the stream has no backpressure. */
  get ready(): Promise<void> {
    return this._readyPromise.promise;
  }

  /**
   * Abort the stream.
   *
   * @param reason - The reason.
   * @returns A promise for completion.
   */
  abort(reason?: unknown): Promise<void> {
    if (this._stream === undefined) {
      return rejectedPromise(new TypeError("The writer has been released"));
    }
    return writableStreamAbort(this._stream, reason);
  }

  /**
   * Close the stream after queued chunks are written.
   *
   * @returns A promise for completion.
   */
  close(): Promise<void> {
    const stream = this._stream;
    if (stream === undefined) {
      return rejectedPromise(new TypeError("The writer has been released"));
    }
    if (writableStreamCloseQueuedOrInFlight(stream)) {
      return rejectedPromise(new TypeError("The stream is already closing"));
    }
    return writableStreamClose(stream);
  }

  /** Release the lock. */
  releaseLock(): void {
    if (this._stream === undefined) {
      return;
    }
    writableStreamDefaultWriterRelease(this);
  }

  /**
   * Write a chunk.
   *
   * @param chunk - The chunk.
   * @returns A promise that settles once the sink has handled it.
   */
  write(chunk: W): Promise<void> {
    if (this._stream === undefined) {
      return rejectedPromise(new TypeError("The writer has been released"));
    }
    return writableStreamDefaultWriterWrite(this, chunk);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "WritableStreamDefaultWriter";
  }
}

/**
 * The spec's AcquireWritableStreamDefaultWriter.
 *
 * @param stream - The stream.
 * @returns A new writer.
 */
export function acquireWritableStreamDefaultWriter<W>(
  stream: WritableStream<W>,
): WritableStreamDefaultWriter<W> {
  return new WritableStreamDefaultWriter<W>(stream);
}

/**
 * The spec's SetUpWritableStreamDefaultWriter.
 *
 * @param writer - The writer.
 * @param stream - The stream.
 */
function setUpWritableStreamDefaultWriter<W>(
  writer: WritableStreamDefaultWriter<W>,
  stream: WritableStream<W>,
): void {
  if (isWritableStreamLocked(stream)) {
    throw new TypeError("The stream is already locked");
  }
  writer._stream = stream;
  stream._writer = writer;
  const state = stream._state;
  if (state === "writable") {
    if (!writableStreamCloseQueuedOrInFlight(stream) && stream._backpressure) {
      writer._readyPromise = new StreamPromise<void>();
    } else {
      writer._readyPromise = resolvedStreamPromise<void>(undefined);
    }
    writer._closedPromise = new StreamPromise<void>();
  } else if (state === "erroring") {
    writer._readyPromise = rejectedStreamPromise<void>(stream._storedError);
    writer._closedPromise = new StreamPromise<void>();
  } else if (state === "closed") {
    writer._readyPromise = resolvedStreamPromise<void>(undefined);
    writer._closedPromise = resolvedStreamPromise<void>(undefined);
  } else {
    const storedError = stream._storedError;
    writer._readyPromise = rejectedStreamPromise<void>(storedError);
    writer._closedPromise = rejectedStreamPromise<void>(storedError);
  }
}

/**
 * The spec's WritableStreamDefaultWriterCloseWithErrorPropagation.
 *
 * @param writer - The writer.
 * @returns A promise for completion.
 */
export function writableStreamDefaultWriterCloseWithErrorPropagation<W>(
  writer: WritableStreamDefaultWriter<W>,
): Promise<void> {
  const stream = writer._stream as WritableStream<W>;
  const state = stream._state;
  if (writableStreamCloseQueuedOrInFlight(stream) || state === "closed") {
    return resolvedVoid();
  }
  if (state === "errored") {
    return rejectedPromise(stream._storedError);
  }
  return writableStreamClose(stream);
}

/**
 * The spec's WritableStreamDefaultWriterEnsureClosedPromiseRejected.
 *
 * @param writer - The writer.
 * @param error - The error.
 */
function writableStreamDefaultWriterEnsureClosedPromiseRejected<W>(
  writer: WritableStreamDefaultWriter<W>,
  error: unknown,
): void {
  if (writer._closedPromise.pending) {
    writer._closedPromise.reject(error);
  } else {
    writer._closedPromise = rejectedStreamPromise<void>(error);
  }
  writer._closedPromise.markHandled();
}

/**
 * The spec's WritableStreamDefaultWriterEnsureReadyPromiseRejected.
 *
 * @param writer - The writer.
 * @param error - The error.
 */
function writableStreamDefaultWriterEnsureReadyPromiseRejected<W>(
  writer: WritableStreamDefaultWriter<W>,
  error: unknown,
): void {
  if (writer._readyPromise.pending) {
    writer._readyPromise.reject(error);
  } else {
    writer._readyPromise = rejectedStreamPromise<void>(error);
  }
  writer._readyPromise.markHandled();
}

/**
 * The spec's WritableStreamDefaultWriterGetDesiredSize.
 *
 * @param writer - The writer.
 * @returns The desired size, or null.
 */
function writableStreamDefaultWriterGetDesiredSize<W>(
  writer: WritableStreamDefaultWriter<W>,
): number | null {
  const stream = writer._stream as WritableStream<W>;
  const state = stream._state;
  if (state === "errored" || state === "erroring") {
    return null;
  }
  if (state === "closed") {
    return 0;
  }
  return writableStreamDefaultControllerGetDesiredSize(
    stream._controller as WritableStreamDefaultController,
  );
}

/**
 * The spec's WritableStreamDefaultWriterRelease.
 *
 * @param writer - The writer.
 */
export function writableStreamDefaultWriterRelease<W>(
  writer: WritableStreamDefaultWriter<W>,
): void {
  const stream = writer._stream as WritableStream<W>;
  const releasedError = new TypeError("The writer's lock was released");
  writableStreamDefaultWriterEnsureReadyPromiseRejected(writer, releasedError);
  writableStreamDefaultWriterEnsureClosedPromiseRejected(writer, releasedError);
  stream._writer = undefined;
  writer._stream = undefined;
}

/**
 * The spec's WritableStreamDefaultWriterWrite.
 *
 * @param writer - The writer.
 * @param chunk - The chunk.
 * @returns A promise for the write.
 */
export function writableStreamDefaultWriterWrite<W>(
  writer: WritableStreamDefaultWriter<W>,
  chunk: W,
): Promise<void> {
  const stream = writer._stream as WritableStream<W>;
  const controller = stream._controller as WritableStreamDefaultController;
  const chunkSize = writableStreamDefaultControllerGetChunkSize(controller, chunk);
  if (stream !== writer._stream) {
    return rejectedPromise(new TypeError("The writer has been released"));
  }
  const state = stream._state;
  if (state === "errored") {
    return rejectedPromise(stream._storedError);
  }
  if (writableStreamCloseQueuedOrInFlight(stream) || state === "closed") {
    return rejectedPromise(
      new TypeError("The stream is closing or closed and cannot be written to"),
    );
  }
  if (state === "erroring") {
    return rejectedPromise(stream._storedError);
  }
  const promise = writableStreamAddWriteRequest(stream);
  writableStreamDefaultControllerWrite(controller, chunk, chunkSize);
  return promise;
}

/** Queue entries: chunks, or the close sentinel. */
type WriteQueueEntry = ValueWithSize<WriteChunk>;

/** A chunk as stored in a writable stream's queue. */
class WriteChunk {
  constructor() {}
}

/** Controls a writable stream. */
export class WritableStreamDefaultController {
  /** @internal */
  _stream: WritableStream<WriteChunk> | undefined = undefined;
  /** @internal */
  _queue: SimpleQueue<WriteQueueEntry> = new SimpleQueue<WriteQueueEntry>();
  /** @internal */
  _queueTotalSize: number = 0;
  /** @internal */
  _abortController: AbortController = new AbortController();
  /** @internal */
  _started: boolean = false;
  /** @internal */
  _strategyHWM: number = 1;
  /** @internal */
  _strategySizeAlgorithm: ((chunk: WriteChunk) => number) | undefined = undefined;
  /** @internal */
  _writeAlgorithm: ((chunk: WriteChunk) => Promise<void>) | undefined = undefined;
  /** @internal */
  _closeAlgorithm: (() => Promise<void>) | undefined = undefined;
  /** @internal */
  _abortAlgorithm: ((reason: unknown) => Promise<void>) | undefined = undefined;

  /** Not constructible by user code. */
  constructor() {
    assertInternalConstruction();
  }

  /** A signal that aborts when the stream is aborted. */
  get signal(): AbortSignal {
    return this._abortController.signal;
  }

  /**
   * Error the stream.
   *
   * @param e - The error.
   */
  error(e?: unknown): void {
    const state = (this._stream as WritableStream<WriteChunk>)._state;
    if (state !== "writable") {
      return;
    }
    writableStreamDefaultControllerError(this, e);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "WritableStreamDefaultController";
  }
}

/**
 * Erase a stream's chunk type for its controller, which stores chunks opaquely.
 *
 * @param stream - The stream.
 * @returns The same stream.
 */
function eraseChunkType<W>(stream: WritableStream<W>): WritableStream<WriteChunk> {
  return stream as WritableStream<WriteChunk>;
}

/**
 * The spec's SetUpWritableStreamDefaultController.
 *
 * @param stream - The stream.
 * @param controller - The controller.
 * @param startAlgorithm - Start steps.
 * @param writeAlgorithm - Write steps.
 * @param closeAlgorithm - Close steps.
 * @param abortAlgorithm - Abort steps.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 */
function setUpWritableStreamDefaultController<W>(
  stream: WritableStream<W>,
  controller: WritableStreamDefaultController,
  startAlgorithm: () => unknown,
  writeAlgorithm: (chunk: W) => Promise<void>,
  closeAlgorithm: () => Promise<void>,
  abortAlgorithm: (reason: unknown) => Promise<void>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: W) => number,
): void {
  controller._stream = eraseChunkType(stream);
  stream._controller = controller;
  controller._queue = new SimpleQueue<WriteQueueEntry>();
  controller._queueTotalSize = 0;
  controller._abortController = new AbortController();
  controller._started = false;
  controller._strategySizeAlgorithm = sizeAlgorithm as (chunk: WriteChunk) => number;
  controller._strategyHWM = highWaterMark;
  controller._writeAlgorithm = writeAlgorithm as (chunk: WriteChunk) => Promise<void>;
  controller._closeAlgorithm = closeAlgorithm;
  controller._abortAlgorithm = abortAlgorithm;
  const backpressure = writableStreamDefaultControllerGetBackpressure(controller);
  writableStreamUpdateBackpressure(stream, backpressure);

  const startResult = startAlgorithm();
  promiseFromResult(startResult).then(
    (): void => {
      controller._started = true;
      writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
    },
    (r: unknown): void => {
      controller._started = true;
      writableStreamDealWithRejection(stream, r);
    },
  );
}

/**
 * The spec's SetUpWritableStreamDefaultControllerFromUnderlyingSink.
 *
 * @param stream - The stream.
 * @param sink - The sink.
 * @param highWaterMark - The high-water mark.
 * @param sizeAlgorithm - Chunk size.
 */
function setUpWritableStreamDefaultControllerFromUnderlyingSink<W>(
  stream: WritableStream<W>,
  sink: UnderlyingSinkDict<W>,
  highWaterMark: number,
  sizeAlgorithm: (chunk: W) => number,
): void {
  const controller = constructInternally(
    (): WritableStreamDefaultController => new WritableStreamDefaultController(),
  );
  const start = sink.start;
  const write = sink.write;
  const close = sink.close;
  const abort = sink.abort;
  const startAlgorithm = (): unknown => (start === undefined ? undefined : start(controller));
  const writeAlgorithm = (chunk: W): Promise<void> => {
    if (write === undefined) {
      return resolvedVoid();
    }
    try {
      return promiseFromResult(write(chunk, controller));
    } catch (e) {
      return rejectedPromise(e);
    }
  };
  const closeAlgorithm = (): Promise<void> => {
    if (close === undefined) {
      return resolvedVoid();
    }
    try {
      return promiseFromResult(close());
    } catch (e) {
      return rejectedPromise(e);
    }
  };
  const abortAlgorithm = (reason: unknown): Promise<void> => {
    if (abort === undefined) {
      return resolvedVoid();
    }
    try {
      return promiseFromResult(abort(reason));
    } catch (e) {
      return rejectedPromise(e);
    }
  };
  setUpWritableStreamDefaultController(
    stream,
    controller,
    startAlgorithm,
    writeAlgorithm,
    closeAlgorithm,
    abortAlgorithm,
    highWaterMark,
    sizeAlgorithm,
  );
}

/** An `UnderlyingSink` dictionary after WebIDL conversion: members read once, callbacks bound. */
class UnderlyingSinkDict<W> {
  abort: ((reason?: unknown) => void | PromiseLike<void>) | undefined = undefined;
  close: (() => void | PromiseLike<void>) | undefined = undefined;
  start: ((controller: WritableStreamDefaultController) => unknown) | undefined = undefined;
  hasType: boolean = false;
  write:
    | ((chunk: W, controller: WritableStreamDefaultController) => void | PromiseLike<void>)
    | undefined = undefined;

  constructor() {}
}

/**
 * Convert an underlying sink as WebIDL would, reading members in lexicographic order.
 *
 * @param sink - The sink, if any.
 * @returns The converted dictionary.
 */
function convertUnderlyingSink<W>(sink: UnderlyingSink<W> | undefined): UnderlyingSinkDict<W> {
  const dict = new UnderlyingSinkDict<W>();
  if (sink === undefined) {
    return dict;
  }
  const abort = sink.abort;
  if (abort !== undefined) {
    if (typeof abort !== "function") {
      throw new TypeError("abort must be a function");
    }
    dict.abort = abort.bind(sink);
  }
  const close = sink.close;
  if (close !== undefined) {
    if (typeof close !== "function") {
      throw new TypeError("close must be a function");
    }
    dict.close = close.bind(sink);
  }
  const start = sink.start;
  if (start !== undefined) {
    if (typeof start !== "function") {
      throw new TypeError("start must be a function");
    }
    dict.start = start.bind(sink);
  }
  dict.hasType = sink.type !== undefined;
  const write = sink.write;
  if (write !== undefined) {
    if (typeof write !== "function") {
      throw new TypeError("write must be a function");
    }
    dict.write = write.bind(sink);
  }
  return dict;
}

/**
 * The spec's WritableStreamDefaultControllerAdvanceQueueIfNeeded.
 *
 * @param controller - The controller.
 */
function writableStreamDefaultControllerAdvanceQueueIfNeeded(
  controller: WritableStreamDefaultController,
): void {
  const stream = controller._stream as WritableStream<WriteChunk>;
  if (!controller._started) {
    return;
  }
  if (stream._inFlightWriteRequest !== undefined) {
    return;
  }
  const state = stream._state;
  if (state === "erroring") {
    writableStreamFinishErroring(stream);
    return;
  }
  if (controller._queue.length === 0) {
    return;
  }
  const entry = controller._queue.peek();
  if (entry.isClose) {
    writableStreamDefaultControllerProcessClose(controller);
  } else {
    writableStreamDefaultControllerProcessWrite(controller, entry.value);
  }
}

/**
 * The spec's WritableStreamDefaultControllerClearAlgorithms.
 *
 * @param controller - The controller.
 */
function writableStreamDefaultControllerClearAlgorithms(
  controller: WritableStreamDefaultController,
): void {
  controller._writeAlgorithm = undefined;
  controller._closeAlgorithm = undefined;
  controller._abortAlgorithm = undefined;
  controller._strategySizeAlgorithm = undefined;
}

/**
 * The spec's WritableStreamDefaultControllerClose.
 *
 * @param controller - The controller.
 */
function writableStreamDefaultControllerClose(controller: WritableStreamDefaultController): void {
  controller._queue.push(new ValueWithSize<WriteChunk>(new WriteChunk(), 0, true));
  writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
}

/**
 * The spec's WritableStreamDefaultControllerErrorIfNeeded.
 *
 * @param controller - The controller.
 * @param error - The error.
 */
export function writableStreamDefaultControllerErrorIfNeeded(
  controller: WritableStreamDefaultController,
  error: unknown,
): void {
  if ((controller._stream as WritableStream<WriteChunk>)._state === "writable") {
    writableStreamDefaultControllerError(controller, error);
  }
}

/**
 * The spec's WritableStreamDefaultControllerGetBackpressure.
 *
 * @param controller - The controller.
 * @returns Whether there is backpressure.
 */
function writableStreamDefaultControllerGetBackpressure(
  controller: WritableStreamDefaultController,
): boolean {
  return writableStreamDefaultControllerGetDesiredSize(controller) <= 0;
}

/**
 * The spec's WritableStreamDefaultControllerGetChunkSize.
 *
 * @param controller - The controller.
 * @param chunk - The chunk.
 * @returns Its size.
 */
function writableStreamDefaultControllerGetChunkSize<W>(
  controller: WritableStreamDefaultController,
  chunk: W,
): number {
  const sizeAlgorithm = controller._strategySizeAlgorithm as ((chunk: W) => number) | undefined;
  if (sizeAlgorithm === undefined) {
    return 1;
  }
  try {
    return sizeAlgorithm(chunk);
  } catch (e) {
    writableStreamDefaultControllerErrorIfNeeded(controller, e);
    return 1;
  }
}

/**
 * The spec's WritableStreamDefaultControllerGetDesiredSize.
 *
 * @param controller - The controller.
 * @returns The desired size.
 */
function writableStreamDefaultControllerGetDesiredSize(
  controller: WritableStreamDefaultController,
): number {
  return controller._strategyHWM - controller._queueTotalSize;
}

/**
 * The spec's WritableStreamDefaultControllerError.
 *
 * @param controller - The controller.
 * @param error - The error.
 */
function writableStreamDefaultControllerError(
  controller: WritableStreamDefaultController,
  error: unknown,
): void {
  const stream = controller._stream as WritableStream<WriteChunk>;
  writableStreamDefaultControllerClearAlgorithms(controller);
  writableStreamStartErroring(stream, error);
}

/**
 * The spec's WritableStreamDefaultControllerProcessClose.
 *
 * @param controller - The controller.
 */
function writableStreamDefaultControllerProcessClose(
  controller: WritableStreamDefaultController,
): void {
  const stream = controller._stream as WritableStream<WriteChunk>;
  writableStreamMarkCloseRequestInFlight(stream);
  controller._queue.shift();
  const sinkClosePromise = (controller._closeAlgorithm as () => Promise<void>)();
  writableStreamDefaultControllerClearAlgorithms(controller);
  sinkClosePromise.then(
    (): void => {
      writableStreamFinishInFlightClose(stream);
    },
    (reason: unknown): void => {
      writableStreamFinishInFlightCloseWithError(stream, reason);
    },
  );
}

/**
 * The spec's WritableStreamDefaultControllerProcessWrite.
 *
 * @param controller - The controller.
 * @param chunk - The chunk.
 */
function writableStreamDefaultControllerProcessWrite(
  controller: WritableStreamDefaultController,
  chunk: WriteChunk,
): void {
  const stream = controller._stream as WritableStream<WriteChunk>;
  writableStreamMarkFirstWriteRequestInFlight(stream);
  const sinkWritePromise = (controller._writeAlgorithm as (chunk: WriteChunk) => Promise<void>)(
    chunk,
  );
  sinkWritePromise.then(
    (): void => {
      writableStreamFinishInFlightWrite(stream);
      const state = stream._state;
      const pair = controller._queue.shift();
      controller._queueTotalSize -= pair.size;
      if (controller._queueTotalSize < 0) {
        controller._queueTotalSize = 0;
      }
      if (!writableStreamCloseQueuedOrInFlight(stream) && state === "writable") {
        writableStreamUpdateBackpressure(
          stream,
          writableStreamDefaultControllerGetBackpressure(controller),
        );
      }
      writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
    },
    (reason: unknown): void => {
      if (stream._state === "writable") {
        writableStreamDefaultControllerClearAlgorithms(controller);
      }
      writableStreamFinishInFlightWriteWithError(stream, reason);
    },
  );
}

/**
 * The spec's WritableStreamDefaultControllerWrite.
 *
 * @param controller - The controller.
 * @param chunk - The chunk.
 * @param chunkSize - Its size.
 */
function writableStreamDefaultControllerWrite<W>(
  controller: WritableStreamDefaultController,
  chunk: W,
  chunkSize: number,
): void {
  const size = Number(chunkSize);
  if (!isNonNegativeNumber(size) || size === Infinity) {
    writableStreamDefaultControllerErrorIfNeeded(
      controller,
      new RangeError("Chunk size must be a finite, non-negative number"),
    );
    return;
  }
  controller._queue.push(new ValueWithSize<WriteChunk>(chunk as WriteChunk, size, false));
  controller._queueTotalSize += size;
  const stream = controller._stream as WritableStream<WriteChunk>;
  if (!writableStreamCloseQueuedOrInFlight(stream) && stream._state === "writable") {
    writableStreamUpdateBackpressure(
      stream,
      writableStreamDefaultControllerGetBackpressure(controller),
    );
  }
  writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
}
