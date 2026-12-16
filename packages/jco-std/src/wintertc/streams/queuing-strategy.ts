/**
 * Queuing strategies (Streams § 7): the `QueuingStrategy` dictionary, `ByteLengthQueuingStrategy`
 * and `CountQueuingStrategy`.
 *
 * Spec deviations:
 * - Brand checks test `instanceof` plus an own internal field, not a true internal slot.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */

/** The `QueuingStrategyInit` dictionary. */
export interface QueuingStrategyInit {
  highWaterMark: number;
}

/** The `QueuingStrategySize` callback: the size of a chunk. */
export interface QueuingStrategySize<T = unknown> {
  (chunk: T): number;
}

/** The `QueuingStrategy` dictionary: a high-water mark and an optional chunk-size function. */
export interface QueuingStrategy<T = unknown> {
  highWaterMark?: number;
  size?: QueuingStrategySize<T>;
}

/**
 * Read `highWaterMark` from a `QueuingStrategyInit` (a required member).
 *
 * @param init - The init dictionary.
 * @returns The high-water mark as a number.
 */
function requiredHighWaterMark(init: QueuingStrategyInit): number {
  if (init === undefined || init === null) {
    throw new TypeError("QueuingStrategyInit is required");
  }
  const value = init.highWaterMark;
  if (value === undefined) {
    throw new TypeError("highWaterMark is required");
  }
  return Number(value);
}

// The size functions are shared by every instance. Method shorthand makes them non-constructible
// functions named `size`, as the spec's built-in functions are.
const byteLengthSizeFunction: QueuingStrategySize<ArrayBufferView> = {
  size(chunk: ArrayBufferView): number {
    return chunk.byteLength;
  },
}.size;

const countSizeFunction: QueuingStrategySize = {
  size(): number {
    return 1;
  },
}.size;

/** A strategy that counts each chunk's `byteLength`. */
export class ByteLengthQueuingStrategy implements QueuingStrategy<ArrayBufferView> {
  /** @internal */
  _highWaterMark: number;

  /**
   * Create the strategy.
   *
   * @param init - Holds the high-water mark, in bytes.
   */
  constructor(init: QueuingStrategyInit) {
    this._highWaterMark = requiredHighWaterMark(init);
  }

  /** The high-water mark, in bytes. */
  get highWaterMark(): number {
    if (!(this instanceof ByteLengthQueuingStrategy) || this._highWaterMark === undefined) {
      throw new TypeError("Illegal invocation");
    }
    return this._highWaterMark;
  }

  /** The size function: a chunk's `byteLength`. The same function for every instance. */
  get size(): QueuingStrategySize<ArrayBufferView> {
    if (!(this instanceof ByteLengthQueuingStrategy) || this._highWaterMark === undefined) {
      throw new TypeError("Illegal invocation");
    }
    return byteLengthSizeFunction;
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "ByteLengthQueuingStrategy";
  }
}

/** A strategy that counts chunks. */
export class CountQueuingStrategy implements QueuingStrategy {
  /** @internal */
  _highWaterMark: number;

  /**
   * Create the strategy.
   *
   * @param init - Holds the high-water mark, in chunks.
   */
  constructor(init: QueuingStrategyInit) {
    this._highWaterMark = requiredHighWaterMark(init);
  }

  /** The high-water mark, in chunks. */
  get highWaterMark(): number {
    if (!(this instanceof CountQueuingStrategy) || this._highWaterMark === undefined) {
      throw new TypeError("Illegal invocation");
    }
    return this._highWaterMark;
  }

  /** The size function: 1 for every chunk. The same function for every instance. */
  get size(): QueuingStrategySize {
    if (!(this instanceof CountQueuingStrategy) || this._highWaterMark === undefined) {
      throw new TypeError("Illegal invocation");
    }
    return countSizeFunction;
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "CountQueuingStrategy";
  }
}

/** A `QueuingStrategy` dictionary after WebIDL conversion (each member read once). */
export class QueuingStrategyDict<T> {
  highWaterMark: number | undefined = undefined;
  size: QueuingStrategySize<T> | undefined = undefined;

  constructor() {}
}

/**
 * Convert a `QueuingStrategy` as WebIDL would: read `highWaterMark`, then `size`, once each.
 *
 * @param strategy - The strategy, if any.
 * @returns The converted dictionary.
 */
export function convertQueuingStrategy<T>(
  strategy: QueuingStrategy<T> | undefined,
): QueuingStrategyDict<T> {
  const dict = new QueuingStrategyDict<T>();
  if (strategy === undefined || strategy === null) {
    return dict;
  }
  if (typeof strategy !== "object" && typeof strategy !== "function") {
    throw new TypeError("The queuing strategy must be an object");
  }
  const highWaterMark = strategy.highWaterMark;
  if (highWaterMark !== undefined) {
    dict.highWaterMark = Number(highWaterMark);
  }
  const size = strategy.size;
  if (size !== undefined) {
    if (typeof size !== "function") {
      throw new TypeError("size must be a function");
    }
    dict.size = size;
  }
  return dict;
}

/**
 * A size algorithm counting every chunk as 1.
 *
 * @returns 1.
 */
function sizeOne(): number {
  return 1;
}

/**
 * The spec's ExtractSizeAlgorithm. The size function is called without a `this` value.
 *
 * @param strategy - The converted strategy.
 * @returns The size algorithm.
 */
export function extractSizeAlgorithm<T>(strategy: QueuingStrategyDict<T>): (chunk: T) => number {
  const size = strategy.size;
  if (size === undefined) {
    return sizeOne;
  }
  return (chunk: T): number => size(chunk);
}
