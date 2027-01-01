/**
 * `CryptoKey`, its internal slots, and the host's key behind it.
 */
import { disposeKey } from "jco:wintertc/crypto@0.1.0";
import type { Key as HostKey } from "jco:wintertc/crypto@0.1.0";

import { domError } from "./errors.js";
import type {
  AesKeyAlgorithm,
  EcKeyAlgorithm,
  HmacKeyAlgorithm,
  KeyAlgorithm,
  KeyType,
  KeyUsage,
} from "./types.js";

/** A key's [[algorithm]] internal slot: the registered names and lengths it was created with. */
export interface AlgorithmSlot {
  readonly name: string;
  /** For HMAC keys: the registered hash name. */
  readonly hash?: string;
  /** For HMAC and AES keys. */
  readonly length?: number;
  /** For EC keys. */
  readonly namedCurve?: string;
}

/**
 * The `KeyAlgorithm` dictionary that `CryptoKey.algorithm` exposes for a slot.
 *
 * @param slot - The key's algorithm.
 * @returns A new dictionary object.
 */
export function algorithmObject(slot: AlgorithmSlot): KeyAlgorithm {
  if (slot.hash !== undefined && slot.length !== undefined) {
    const hmac: HmacKeyAlgorithm = {
      name: slot.name,
      length: slot.length,
      hash: { name: slot.hash },
    };
    return hmac;
  }
  if (slot.length !== undefined) {
    const aes: AesKeyAlgorithm = { name: slot.name, length: slot.length };
    return aes;
  }
  if (slot.namedCurve !== undefined) {
    const ec: EcKeyAlgorithm = { name: slot.name, namedCurve: slot.namedCurve };
    return ec;
  }
  return { name: slot.name };
}

/** The internal slots of a `CryptoKey`. */
export class CryptoKeyState {
  readonly type: KeyType;
  readonly extractable: boolean;
  readonly algorithm: AlgorithmSlot;
  readonly usages: KeyUsage[];
  /** The host's key; `null` once it has been disposed of. */
  hostKey: HostKey | null;
  /** The object `CryptoKey.algorithm` returns. */
  readonly algorithmCached: KeyAlgorithm;
  /** The array `CryptoKey.usages` returns. */
  readonly usagesCached: KeyUsage[];

  /**
   * @param type - The key type.
   * @param extractable - Whether the key can be exported.
   * @param algorithm - The key's algorithm.
   * @param usages - The normalized usages.
   * @param hostKey - The host's key.
   */
  constructor(
    type: KeyType,
    extractable: boolean,
    algorithm: AlgorithmSlot,
    usages: KeyUsage[],
    hostKey: HostKey,
  ) {
    this.type = type;
    this.extractable = extractable;
    this.algorithm = algorithm;
    this.usages = usages;
    this.hostKey = hostKey;
    this.algorithmCached = algorithmObject(algorithm);
    this.usagesCached = usages.slice();
  }
}

/** The state for the `CryptoKey` being created by `makeKey`; `null` otherwise. */
let pendingState: CryptoKeyState | null = null;

/** The internal slots of every key, keyed by the key; created with the first key. */
let keyStates: WeakMap<CryptoKey, CryptoKeyState> | null = null;

/**
 * The map holding every key's internal slots.
 *
 * @returns The map, created on first use.
 */
function stateMap(): WeakMap<CryptoKey, CryptoKeyState> {
  if (keyStates === null) {
    keyStates = new WeakMap();
  }
  return keyStates;
}

/**
 * Read the internal slots of a key.
 *
 * @param key - The key.
 * @returns Its state.
 * @throws `TypeError` if `key` was not made by this module.
 */
export function stateOf(key: CryptoKey): CryptoKeyState {
  const state = stateMap().get(key);
  if (state === undefined) {
    throw new TypeError("Illegal invocation: not a CryptoKey");
  }
  return state;
}

/**
 * Whether a value is a `CryptoKey` (has its internal slots).
 *
 * @param value - The value.
 * @returns `true` for keys made by this module.
 */
export function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof value === "object" && value !== null && stateMap().has(value as CryptoKey);
}

/** A key, as `SubtleCrypto` creates and uses it. */
export class CryptoKey {
  /** Not for user code: keys come from `SubtleCrypto`. */
  constructor() {
    const state = pendingState;
    pendingState = null;
    if (state === null) {
      throw new TypeError("Illegal constructor");
    }
    stateMap().set(this, state);
  }

  /** `"secret"`, `"private"` or `"public"`. */
  get type(): KeyType {
    return stateOf(this).type;
  }

  /** Whether `exportKey` and `wrapKey` may export the key. */
  get extractable(): boolean {
    return stateOf(this).extractable;
  }

  /**
   * The key's algorithm and its parameters: an `HmacKeyAlgorithm`, `AesKeyAlgorithm`,
   * `EcKeyAlgorithm` or plain `KeyAlgorithm`. The same object on every read.
   */
  get algorithm(): KeyAlgorithm {
    return stateOf(this).algorithmCached;
  }

  /** What the key may be used for. The same array on every read. */
  get usages(): KeyUsage[] {
    return stateOf(this).usagesCached;
  }

  /** `"CryptoKey"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "CryptoKey";
  }
}

/**
 * Create a `CryptoKey`.
 *
 * @param type - The key type.
 * @param extractable - Whether it can be exported.
 * @param algorithm - Its algorithm.
 * @param usages - Its normalized usages.
 * @param hostKey - The host's key, which the host discards when the key is garbage collected.
 * @returns The key.
 */
export function makeKey(
  type: KeyType,
  extractable: boolean,
  algorithm: AlgorithmSlot,
  usages: KeyUsage[],
  hostKey: HostKey,
): CryptoKey {
  pendingState = new CryptoKeyState(type, extractable, algorithm, usages, hostKey);
  return new CryptoKey();
}

/**
 * The host's key behind a `CryptoKey`.
 *
 * @param key - The key.
 * @returns The host's key.
 * @throws `InvalidAccessError` if the key was disposed of.
 */
export function hostKeyOf(key: CryptoKey): HostKey {
  const { hostKey } = stateOf(key);
  if (hostKey === null) {
    throw domError("InvalidAccessError", "Key was disposed of");
  }
  return hostKey;
}

/** The host keys given back to the host, which must not be passed to it again. */
// Creating the set at module scope has no observable effect.
const released = /* @__PURE__ */ new WeakSet<HostKey>();

/**
 * Give a key back to the host, which discards its material. Does nothing if it was given back
 * before.
 *
 * @param hostKey - The host's key.
 */
export function releaseHostKey(hostKey: HostKey): void {
  if (!released.has(hostKey)) {
    released.add(hostKey);
    disposeKey(hostKey);
  }
}

/**
 * Have the host discard a key's material. Does nothing if it already has.
 *
 * @param state - The key's state.
 */
export function disposeKeyState(state: CryptoKeyState): void {
  const { hostKey } = state;
  if (hostKey !== null) {
    state.hostKey = null;
    releaseHostKey(hostKey);
  }
}

/**
 * Have the host discard a key's material now, rather than when the key is garbage collected.
 *
 * Non-standard: the Web Cryptography API has no way to release a key. It exists because key
 * material is held by the host, outside the JavaScript heap, and is otherwise discarded only when
 * the key is garbage collected, which may be late or never; a component that creates many
 * short-lived keys can release them deterministically. The key must not be used afterwards;
 * operations on it reject with `InvalidAccessError`. Repeated calls are harmless.
 *
 * @param key - The key to dispose of.
 * @throws `TypeError` if `key` is not a `CryptoKey`.
 */
export function disposeCryptoKey(key: CryptoKey): void {
  if (!isCryptoKey(key)) {
    throw new TypeError("key is not a CryptoKey");
  }
  disposeKeyState(stateOf(key));
}

/**
 * The algorithm of a key without parameters.
 *
 * @param name - The registered name.
 * @returns The key algorithm.
 */
export function plainAlgorithm(name: string): AlgorithmSlot {
  return { name };
}

/**
 * The key algorithm of an HMAC key.
 *
 * @param hash - The registered hash name.
 * @param length - The key length in bits.
 * @returns The key algorithm.
 */
export function hmacAlgorithm(hash: string, length: number): AlgorithmSlot {
  return { name: "HMAC", length, hash };
}

/**
 * The key algorithm of an AES-GCM key.
 *
 * @param length - The key length in bits.
 * @returns The key algorithm.
 */
export function aesAlgorithm(length: number): AlgorithmSlot {
  return { name: "AES-GCM", length };
}

/**
 * The key algorithm of an ECDSA key.
 *
 * @param namedCurve - The curve name.
 * @returns The key algorithm.
 */
export function ecAlgorithm(namedCurve: string): AlgorithmSlot {
  return { name: "ECDSA", namedCurve };
}

/**
 * Check that `key` is for `name` and allows `usage`.
 *
 * @param key - The key.
 * @param name - The normalized algorithm name.
 * @param usage - The usage needed.
 * @throws `InvalidAccessError` otherwise.
 */
export function checkKey(key: CryptoKey, name: string, usage: KeyUsage): void {
  if (!isCryptoKey(key)) {
    throw new TypeError("key is not a CryptoKey");
  }
  const state = stateOf(key);
  if (state.algorithm.name !== name) {
    throw domError("InvalidAccessError", `Key is not a ${name} key`);
  }
  if (state.usages.indexOf(usage) < 0) {
    throw domError("InvalidAccessError", `Key does not allow "${usage}"`);
  }
}
