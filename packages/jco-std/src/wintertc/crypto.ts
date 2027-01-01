/**
 * `Crypto` and `crypto` (WebCrypto § 10): `getRandomValues()`, `randomUUID()` and `subtle`.
 *
 * `subtle` needs `jco:wintertc/crypto` from the host (see `subtle-crypto.ts`), and so does every
 * component that imports this module. `random.ts` has the two other methods without it.
 */
import { checkArgumentCount } from "./internal/webidl.js";
import { getRandomValues, randomUUID } from "./random.js";
import type { IntegerTypedArray } from "./random.js";
import { SubtleCrypto, createSubtleCrypto } from "./subtle-crypto.js";

export type { IntegerTypedArray } from "./random.js";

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
    return getRandomValues(array);
  }

  /**
   * A random (version 4) UUID.
   *
   * @returns The UUID in lowercase hyphenated form.
   */
  randomUUID(): string {
    return randomUUID();
  }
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
