/**
 * Transform streams (Streams § 6): `TransformStream` and `TransformStreamDefaultController`.
 *
 * Spec deviations:
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import {
  StreamPromise,
  assertInternalConstruction,
  constructInternally,
  extractHighWaterMark,
  promiseFromResult,
  rejectedPromise,
  resolvedVoid,
} from "./internal.js";
import { convertQueuingStrategy, extractSizeAlgorithm } from "./queuing-strategy.js";
import type { QueuingStrategy } from "./queuing-strategy.js";
import {
  ReadableStream,
  ReadableStreamDefaultController,
  createReadableStream,
  readableStreamDefaultControllerCanCloseOrEnqueue,
  readableStreamDefaultControllerClose,
  readableStreamDefaultControllerEnqueue,
  readableStreamDefaultControllerError,
  readableStreamDefaultControllerGetDesiredSize,
  readableStreamDefaultControllerHasBackpressure,
} from "./readable.js";
import {
  WritableStream,
  WritableStreamDefaultController,
  createWritableStream,
  writableStreamDefaultControllerErrorIfNeeded,
} from "./writable.js";

/**
 * The `Transformer` dictionary. Each callback is called with the dictionary object as `this`.
 */
export interface Transformer<I = unknown, O = unknown> {
  /**
   * Called when the readable side is canceled or the writable side aborted.
   *
   * @param reason - The reason.
   */
  cancel?(reason: unknown): void | PromiseLike<void>;

  /**
   * Called when the writable side closes, after every chunk is transformed.
   *
   * @param controller - The stream's controller.
   */
  flush?(controller: TransformStreamDefaultController<O>): void | PromiseLike<void>;

  /** Reserved by the spec; must be undefined. */
  readableType?: undefined;

  /**
   * Called once, when the stream is created.
   *
   * @param controller - The stream's controller.
   */
  start?(controller: TransformStreamDefaultController<O>): unknown;

  /**
   * Called for each chunk written. Without it, chunks pass through unchanged.
   *
   * @param chunk - The chunk.
   * @param controller - The stream's controller.
   */
  transform?(chunk: I, controller: TransformStreamDefaultController<O>): void | PromiseLike<void>;

  /** Reserved by the spec; must be undefined. */
  writableType?: undefined;
}

/** A writable side and a readable side connected by a transformer. */
export class TransformStream<I = unknown, O = unknown> {
  /** @internal */
  _readable: ReadableStream<O>;
  /** @internal */
  _writable: WritableStream<I>;
  /** @internal */
  _backpressure: boolean = false;
  /** @internal */
  _backpressureChangePromise: StreamPromise<void> | undefined = undefined;
  /** @internal */
  _controller: TransformStreamDefaultController<O> | undefined = undefined;

  /**
   * Create a transform stream.
   *
   * @param transformer - The transformer.
   * @param writableStrategy - Queuing strategy for the writable side.
   * @param readableStrategy - Queuing strategy for the readable side.
   */
  constructor(
    transformer?: Transformer<I, O>,
    writableStrategy?: QueuingStrategy<I>,
    readableStrategy?: QueuingStrategy<O>,
  ) {
    if (transformer === null) {
      throw new TypeError("transformer must be an object");
    }
    // WebIDL converts the strategy arguments first; the transformer's members are read in the body.
    const writableStrategyDict = convertQueuingStrategy(writableStrategy);
    const readableStrategyDict = convertQueuingStrategy(readableStrategy);
    const transformerDict = convertTransformer(transformer);
    if (transformerDict.hasReadableType) {
      throw new RangeError("Invalid readableType specified");
    }
    if (transformerDict.hasWritableType) {
      throw new RangeError("Invalid writableType specified");
    }
    const readableHighWaterMark = extractHighWaterMark(readableStrategyDict.highWaterMark, 0);
    const readableSizeAlgorithm = extractSizeAlgorithm(readableStrategyDict);
    const writableHighWaterMark = extractHighWaterMark(writableStrategyDict.highWaterMark, 1);
    const writableSizeAlgorithm = extractSizeAlgorithm(writableStrategyDict);
    const startPromise = new StreamPromise<void>();

    // InitializeTransformStream: both sides start once the transformer's start has settled.
    const startAlgorithm = (): Promise<void> => startPromise.promise;
    this._writable = createWritableStream<I>(
      startAlgorithm,
      (chunk: I): Promise<void> => transformStreamDefaultSinkWriteAlgorithm(this, chunk),
      (): Promise<void> => transformStreamDefaultSinkCloseAlgorithm(this),
      (reason: unknown): Promise<void> => transformStreamDefaultSinkAbortAlgorithm(this, reason),
      writableHighWaterMark,
      writableSizeAlgorithm,
    );
    this._readable = createReadableStream<O>(
      startAlgorithm,
      (): Promise<void> => transformStreamDefaultSourcePullAlgorithm(this),
      (reason: unknown): Promise<void> => transformStreamDefaultSourceCancelAlgorithm(this, reason),
      readableHighWaterMark,
      readableSizeAlgorithm,
    );
    this._backpressure = false;
    this._backpressureChangePromise = undefined;
    transformStreamSetBackpressure(this, true);

    setUpTransformStreamDefaultControllerFromTransformer(this, transformerDict);
    const start = transformerDict.start;
    if (start === undefined) {
      startPromise.resolve(undefined);
    } else {
      // A synchronous throw from start propagates out of the constructor. A non-promise result
      // resolves startPromise at once.
      const startResult = start(this._controller as TransformStreamDefaultController<O>);
      if (startResult === undefined) {
        startPromise.resolve(undefined);
      } else {
        promiseFromResult(startResult).then(
          (): void => startPromise.resolve(undefined),
          (e: unknown): void => startPromise.reject(e),
        );
      }
    }
  }

  /** The readable side. */
  get readable(): ReadableStream<O> {
    return this._readable;
  }

  /** The writable side. */
  get writable(): WritableStream<I> {
    return this._writable;
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "TransformStream";
  }
}

/**
 * The readable side's controller.
 *
 * @param stream - The transform stream.
 * @returns The controller.
 */
function readableController<I, O>(
  stream: TransformStream<I, O>,
): ReadableStreamDefaultController<O> {
  return stream._readable._controller as ReadableStreamDefaultController<O>;
}

/**
 * The writable side's controller.
 *
 * @param stream - The transform stream.
 * @returns The controller.
 */
function writableController<I, O>(stream: TransformStream<I, O>): WritableStreamDefaultController {
  return stream._writable._controller as WritableStreamDefaultController;
}

/**
 * The spec's TransformStreamError.
 *
 * @param stream - The stream.
 * @param e - The error.
 */
function transformStreamError<I, O>(stream: TransformStream<I, O>, e: unknown): void {
  readableStreamDefaultControllerError(readableController(stream), e);
  transformStreamErrorWritableAndUnblockWrite(stream, e);
}

/**
 * The spec's TransformStreamErrorWritableAndUnblockWrite.
 *
 * @param stream - The stream.
 * @param e - The error.
 */
function transformStreamErrorWritableAndUnblockWrite<I, O>(
  stream: TransformStream<I, O>,
  e: unknown,
): void {
  transformStreamDefaultControllerClearAlgorithms(
    stream._controller as TransformStreamDefaultController<O>,
  );
  writableStreamDefaultControllerErrorIfNeeded(writableController(stream), e);
  transformStreamUnblockWrite(stream);
}

/**
 * The spec's TransformStreamSetBackpressure.
 *
 * @param stream - The stream.
 * @param backpressure - The new backpressure.
 */
function transformStreamSetBackpressure<I, O>(
  stream: TransformStream<I, O>,
  backpressure: boolean,
): void {
  if (stream._backpressureChangePromise !== undefined) {
    stream._backpressureChangePromise.resolve(undefined);
  }
  stream._backpressureChangePromise = new StreamPromise<void>();
  stream._backpressure = backpressure;
}

/**
 * The spec's TransformStreamUnblockWrite.
 *
 * @param stream - The stream.
 */
function transformStreamUnblockWrite<I, O>(stream: TransformStream<I, O>): void {
  if (stream._backpressure) {
    transformStreamSetBackpressure(stream, false);
  }
}

/** Lets a transformer enqueue output, error or terminate the stream. */
export class TransformStreamDefaultController<O = unknown> {
  /** @internal */
  _stream: TransformStream<OpaqueChunk, O> | undefined = undefined;
  /** @internal */
  _finishPromise: StreamPromise<void> | undefined = undefined;
  /** @internal */
  _transformAlgorithm: ((chunk: OpaqueChunk) => Promise<void>) | undefined = undefined;
  /** @internal */
  _flushAlgorithm: (() => Promise<void>) | undefined = undefined;
  /** @internal */
  _cancelAlgorithm: ((reason: unknown) => Promise<void>) | undefined = undefined;

  /** Not constructible by user code. */
  constructor() {
    assertInternalConstruction();
  }

  /** How much more the readable side wants, or null if errored. */
  get desiredSize(): number | null {
    return readableStreamDefaultControllerGetDesiredSize(
      readableController(this._stream as TransformStream<OpaqueChunk, O>),
    );
  }

  /**
   * Enqueue a chunk on the readable side.
   *
   * @param chunk - The chunk.
   */
  enqueue(chunk: O): void {
    transformStreamDefaultControllerEnqueue(this, chunk);
  }

  /**
   * Error both sides.
   *
   * @param reason - The error.
   */
  error(reason?: unknown): void {
    transformStreamError(this._stream as TransformStream<OpaqueChunk, O>, reason);
  }

  /** Close the readable side and error the writable side. */
  terminate(): void {
    transformStreamDefaultControllerTerminate(this);
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "TransformStreamDefaultController";
  }
}

/** The writable side's chunk type, which the controller doesn't need to know. */
class OpaqueChunk {
  constructor() {}
}

/**
 * The spec's SetUpTransformStreamDefaultControllerFromTransformer (with SetUpTransformStreamDefaultController).
 *
 * @param stream - The stream.
 * @param transformer - The transformer.
 */
function setUpTransformStreamDefaultControllerFromTransformer<I, O>(
  stream: TransformStream<I, O>,
  transformer: TransformerDict<I, O>,
): void {
  const controller = constructInternally(
    (): TransformStreamDefaultController<O> => new TransformStreamDefaultController<O>(),
  );
  const transform = transformer.transform;
  const flush = transformer.flush;
  const cancel = transformer.cancel;
  const transformAlgorithm = (chunk: I): Promise<void> => {
    try {
      if (transform !== undefined) {
        return promiseFromResult(transform(chunk, controller));
      }
      // The default transform is the identity, so the input chunk is passed on as output.
      const opaque = chunk as OpaqueChunk;
      transformStreamDefaultControllerEnqueue(controller, opaque as O);
      return resolvedVoid();
    } catch (e) {
      return rejectedPromise(e);
    }
  };
  const flushAlgorithm = (): Promise<void> => {
    if (flush === undefined) {
      return resolvedVoid();
    }
    try {
      return promiseFromResult(flush(controller));
    } catch (e) {
      return rejectedPromise(e);
    }
  };
  const cancelAlgorithm = (reason: unknown): Promise<void> => {
    if (cancel === undefined) {
      return resolvedVoid();
    }
    try {
      return promiseFromResult(cancel(reason));
    } catch (e) {
      return rejectedPromise(e);
    }
  };
  controller._stream = stream as TransformStream<OpaqueChunk, O>;
  stream._controller = controller;
  controller._transformAlgorithm = transformAlgorithm as (chunk: OpaqueChunk) => Promise<void>;
  controller._flushAlgorithm = flushAlgorithm;
  controller._cancelAlgorithm = cancelAlgorithm;
}

/** A `Transformer` dictionary after WebIDL conversion: members read once, callbacks bound. */
class TransformerDict<I, O> {
  cancel: ((reason: unknown) => void | PromiseLike<void>) | undefined = undefined;
  flush:
    | ((controller: TransformStreamDefaultController<O>) => void | PromiseLike<void>)
    | undefined = undefined;
  hasReadableType: boolean = false;
  start: ((controller: TransformStreamDefaultController<O>) => unknown) | undefined = undefined;
  transform:
    | ((chunk: I, controller: TransformStreamDefaultController<O>) => void | PromiseLike<void>)
    | undefined = undefined;
  hasWritableType: boolean = false;

  constructor() {}
}

/**
 * Convert a transformer as WebIDL would, reading members in lexicographic order.
 *
 * @param transformer - The transformer, if any.
 * @returns The converted dictionary.
 */
function convertTransformer<I, O>(
  transformer: Transformer<I, O> | undefined,
): TransformerDict<I, O> {
  const dict = new TransformerDict<I, O>();
  if (transformer === undefined) {
    return dict;
  }
  const cancel = transformer.cancel;
  if (cancel !== undefined) {
    if (typeof cancel !== "function") {
      throw new TypeError("cancel must be a function");
    }
    dict.cancel = cancel.bind(transformer);
  }
  const flush = transformer.flush;
  if (flush !== undefined) {
    if (typeof flush !== "function") {
      throw new TypeError("flush must be a function");
    }
    dict.flush = flush.bind(transformer);
  }
  dict.hasReadableType = transformer.readableType !== undefined;
  const start = transformer.start;
  if (start !== undefined) {
    if (typeof start !== "function") {
      throw new TypeError("start must be a function");
    }
    dict.start = start.bind(transformer);
  }
  const transform = transformer.transform;
  if (transform !== undefined) {
    if (typeof transform !== "function") {
      throw new TypeError("transform must be a function");
    }
    dict.transform = transform.bind(transformer);
  }
  dict.hasWritableType = transformer.writableType !== undefined;
  return dict;
}

/**
 * The spec's TransformStreamDefaultControllerClearAlgorithms.
 *
 * @param controller - The controller.
 */
function transformStreamDefaultControllerClearAlgorithms<O>(
  controller: TransformStreamDefaultController<O>,
): void {
  controller._transformAlgorithm = undefined;
  controller._flushAlgorithm = undefined;
  controller._cancelAlgorithm = undefined;
}

/**
 * The spec's TransformStreamDefaultControllerEnqueue.
 *
 * @param controller - The controller.
 * @param chunk - The chunk.
 */
function transformStreamDefaultControllerEnqueue<O>(
  controller: TransformStreamDefaultController<O>,
  chunk: O,
): void {
  const stream = controller._stream as TransformStream<OpaqueChunk, O>;
  const readable = readableController(stream);
  if (!readableStreamDefaultControllerCanCloseOrEnqueue(readable)) {
    throw new TypeError("Readable side is not in a state that permits enqueue");
  }
  try {
    readableStreamDefaultControllerEnqueue(readable, chunk);
  } catch (e) {
    transformStreamErrorWritableAndUnblockWrite(stream, e);
    throw stream._readable._storedError;
  }
  const backpressure = readableStreamDefaultControllerHasBackpressure(readable);
  if (backpressure !== stream._backpressure) {
    transformStreamSetBackpressure(stream, true);
  }
}

/**
 * The spec's TransformStreamDefaultControllerPerformTransform.
 *
 * @param controller - The controller.
 * @param chunk - The chunk.
 * @returns A promise for the transform.
 */
function transformStreamDefaultControllerPerformTransform<O>(
  controller: TransformStreamDefaultController<O>,
  chunk: OpaqueChunk,
): Promise<void> {
  const transformPromise = (
    controller._transformAlgorithm as (chunk: OpaqueChunk) => Promise<void>
  )(chunk);
  return transformPromise.then(undefined, (r: unknown): Promise<void> => {
    transformStreamError(controller._stream as TransformStream<OpaqueChunk, O>, r);
    return rejectedPromise(r);
  });
}

/**
 * The spec's TransformStreamDefaultControllerTerminate.
 *
 * @param controller - The controller.
 */
function transformStreamDefaultControllerTerminate<O>(
  controller: TransformStreamDefaultController<O>,
): void {
  const stream = controller._stream as TransformStream<OpaqueChunk, O>;
  readableStreamDefaultControllerClose(readableController(stream));
  transformStreamErrorWritableAndUnblockWrite(stream, new TypeError("TransformStream terminated"));
}

/**
 * The spec's TransformStreamDefaultSinkWriteAlgorithm.
 *
 * @param stream - The stream.
 * @param chunk - The chunk.
 * @returns A promise for the write.
 */
function transformStreamDefaultSinkWriteAlgorithm<I, O>(
  stream: TransformStream<I, O>,
  chunk: I,
): Promise<void> {
  const controller = stream._controller as TransformStreamDefaultController<O>;
  const opaqueChunk = chunk as OpaqueChunk;
  if (stream._backpressure) {
    const backpressureChangePromise = stream._backpressureChangePromise as StreamPromise<void>;
    return backpressureChangePromise.promise.then((): Promise<void> => {
      const writable = stream._writable;
      if (writable._state === "erroring") {
        return rejectedPromise(writable._storedError);
      }
      return transformStreamDefaultControllerPerformTransform(controller, opaqueChunk);
    });
  }
  return transformStreamDefaultControllerPerformTransform(controller, opaqueChunk);
}

/**
 * The spec's TransformStreamDefaultSinkAbortAlgorithm.
 *
 * @param stream - The stream.
 * @param reason - The reason.
 * @returns A promise for completion.
 */
function transformStreamDefaultSinkAbortAlgorithm<I, O>(
  stream: TransformStream<I, O>,
  reason: unknown,
): Promise<void> {
  const controller = stream._controller as TransformStreamDefaultController<O>;
  if (controller._finishPromise !== undefined) {
    return controller._finishPromise.promise;
  }
  const readable = stream._readable;
  const finishPromise = new StreamPromise<void>();
  controller._finishPromise = finishPromise;
  const cancelPromise = (controller._cancelAlgorithm as (reason: unknown) => Promise<void>)(reason);
  transformStreamDefaultControllerClearAlgorithms(controller);
  cancelPromise.then(
    (): void => {
      if (readable._state === "errored") {
        finishPromise.reject(readable._storedError);
      } else {
        readableStreamDefaultControllerError(readableController(stream), reason);
        finishPromise.resolve(undefined);
      }
    },
    (r: unknown): void => {
      readableStreamDefaultControllerError(readableController(stream), r);
      finishPromise.reject(r);
    },
  );
  return finishPromise.promise;
}

/**
 * The spec's TransformStreamDefaultSinkCloseAlgorithm.
 *
 * @param stream - The stream.
 * @returns A promise for completion.
 */
function transformStreamDefaultSinkCloseAlgorithm<I, O>(
  stream: TransformStream<I, O>,
): Promise<void> {
  const controller = stream._controller as TransformStreamDefaultController<O>;
  if (controller._finishPromise !== undefined) {
    return controller._finishPromise.promise;
  }
  const readable = stream._readable;
  const finishPromise = new StreamPromise<void>();
  controller._finishPromise = finishPromise;
  const flushPromise = (controller._flushAlgorithm as () => Promise<void>)();
  transformStreamDefaultControllerClearAlgorithms(controller);
  flushPromise.then(
    (): void => {
      if (readable._state === "errored") {
        finishPromise.reject(readable._storedError);
      } else {
        readableStreamDefaultControllerClose(readableController(stream));
        finishPromise.resolve(undefined);
      }
    },
    (r: unknown): void => {
      readableStreamDefaultControllerError(readableController(stream), r);
      finishPromise.reject(r);
    },
  );
  return finishPromise.promise;
}

/**
 * The spec's TransformStreamDefaultSourceCancelAlgorithm.
 *
 * @param stream - The stream.
 * @param reason - The reason.
 * @returns A promise for completion.
 */
function transformStreamDefaultSourceCancelAlgorithm<I, O>(
  stream: TransformStream<I, O>,
  reason: unknown,
): Promise<void> {
  const controller = stream._controller as TransformStreamDefaultController<O>;
  if (controller._finishPromise !== undefined) {
    return controller._finishPromise.promise;
  }
  const writable = stream._writable;
  const finishPromise = new StreamPromise<void>();
  controller._finishPromise = finishPromise;
  const cancelPromise = (controller._cancelAlgorithm as (reason: unknown) => Promise<void>)(reason);
  transformStreamDefaultControllerClearAlgorithms(controller);
  cancelPromise.then(
    (): void => {
      if (writable._state === "errored") {
        finishPromise.reject(writable._storedError);
      } else {
        writableStreamDefaultControllerErrorIfNeeded(writableController(stream), reason);
        transformStreamUnblockWrite(stream);
        finishPromise.resolve(undefined);
      }
    },
    (r: unknown): void => {
      writableStreamDefaultControllerErrorIfNeeded(writableController(stream), r);
      transformStreamUnblockWrite(stream);
      finishPromise.reject(r);
    },
  );
  return finishPromise.promise;
}

/**
 * The spec's TransformStreamDefaultSourcePullAlgorithm.
 *
 * @param stream - The stream.
 * @returns A promise that resolves when backpressure changes.
 */
function transformStreamDefaultSourcePullAlgorithm<I, O>(
  stream: TransformStream<I, O>,
): Promise<void> {
  transformStreamSetBackpressure(stream, false);
  return (stream._backpressureChangePromise as StreamPromise<void>).promise;
}
