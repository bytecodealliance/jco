/**
 * `Crypto` and `crypto` (WebCrypto § 10): `getRandomValues()`, `randomUUID()` and `subtle`.
 *
 * `subtle` needs the `jco:wintertc/crypto` component (see `subtle-crypto.ts`).
 *
 * Spec deviations: `getRandomValues` is typed to take the integer typed arrays the spec accepts
 * rather than any `ArrayBufferView`; other views from untyped code are rejected at run time with
 * `TypeMismatchError`, as specified.
 */
import { DOMException, QuotaExceededError } from "./dom-exception.js";
import { rejectShared } from "./internal/buffers.js";
import { fillRandom } from "./internal/random.js";
import { checkArgumentCount } from "./internal/webidl.js";
import { SubtleCrypto, createSubtleCrypto } from "./subtle-crypto.js";

/** The largest `getRandomValues` request, in bytes. */
const QUOTA = 65536;

/** Hexadecimal digits, indexed by value. */
const HEX = "0123456789abcdef";

/** The typed arrays `getRandomValues` fills. */
export type IntegerTypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | BigInt64Array
  | BigUint64Array;

/** Whether this module is creating the `crypto` instance. */
let constructing = false;

/** The `Crypto` interface. */
export class Crypto {
  /** `"Crypto"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "Crypto";
  }

  readonly #subtle: SubtleCrypto;

  /** Not for user code: the only instance is `crypto`. */
  constructor() {
    if (!constructing) {
      throw new TypeError("Illegal constructor");
    }
    this.#subtle = createSubtleCrypto();
  }

  /** The `SubtleCrypto` instance; the same object on every read. */
  get subtle(): SubtleCrypto {
    return this.#subtle;
  }

  /**
   * Fill an integer typed array with cryptographically secure random values.
   *
   * @param array - An integer typed array of at most 65536 bytes.
   * @returns The same array.
   * @throws `TypeMismatchError` for other views, `QuotaExceededError` above 65536 bytes.
   */
  getRandomValues<T extends IntegerTypedArray>(array: T): T {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'getRandomValues' on 'Crypto'");
    const view: unknown = array;
    if (!ArrayBuffer.isView(view)) {
      throw new TypeError(
        "Failed to execute 'getRandomValues' on 'Crypto': parameter 1 is not of type 'ArrayBufferView'",
      );
    }
    rejectShared(view, "The array passed to getRandomValues");
    if (!isIntegerArray(view)) {
      throw new DOMException(
        "The provided ArrayBufferView is not an integer array type",
        "TypeMismatchError",
      );
    }
    if (view.byteLength > QUOTA) {
      throw new QuotaExceededError(
        `The ArrayBufferView's byte length (${view.byteLength}) exceeds the number of bytes of entropy available via this API (${QUOTA})`,
      );
    }
    if (view.byteLength > 0) {
      fillRandom(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    }
    return array;
  }

  /**
   * A random (version 4) UUID.
   *
   * @returns The UUID in lowercase hyphenated form.
   */
  randomUUID(): string {
    const bytes = new Uint8Array(16);
    fillRandom(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    let out = "";
    for (let i = 0; i < 16; i++) {
      if (i === 4 || i === 6 || i === 8 || i === 10) {
        out += "-";
      }
      const byte = bytes[i] ?? 0;
      out += HEX.charAt(byte >> 4) + HEX.charAt(byte & 0x0f);
    }
    return out;
  }
}

/**
 * Whether a view is one of the integer typed arrays `getRandomValues` accepts.
 *
 * @param view - The view.
 * @returns `true` for `Int8Array` through `BigUint64Array`, excluding floats and `DataView`.
 */
function isIntegerArray(view: ArrayBufferView): view is IntegerTypedArray {
  return (
    view instanceof Int8Array ||
    view instanceof Uint8Array ||
    view instanceof Uint8ClampedArray ||
    view instanceof Int16Array ||
    view instanceof Uint16Array ||
    view instanceof Int32Array ||
    view instanceof Uint32Array ||
    view instanceof BigInt64Array ||
    view instanceof BigUint64Array
  );
}

/**
 * Create the `crypto` instance.
 *
 * @returns The instance.
 */
function createCrypto(): Crypto {
  constructing = true;
  try {
    return new Crypto();
  } finally {
    constructing = false;
  }
}

/** The `crypto` object. */
// `Crypto` and its `SubtleCrypto` hold no state, so creating them at module scope has no
// observable effect; no WASI function is called until a method runs.
export const crypto: Crypto = /* @__PURE__ */ createCrypto();
