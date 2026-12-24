/**
 * `SubtleCrypto` and `CryptoKey` (Web Cryptography API, Level 2).
 *
 * The cryptography runs in the `jco:wintertc/crypto` component (RustCrypto crates), so a component
 * that uses this module imports `jco:wintertc/crypto@0.1.0` and must be composed with
 * `wintertc-crypto.wasm`. Each `CryptoKey` holds a handle to a key resource of that component:
 * the material of a non-extractable key never enters JavaScript. Randomness for key generation
 * comes from `wasi:random/random` and is passed to the component as a seed.
 *
 * A key's material is freed when the `CryptoKey` is garbage collected (through a
 * `FinalizationRegistry`, where the engine has one). `disposeCryptoKey(key)` frees it right away,
 * for code that wants to release key material deterministically.
 *
 * Supported algorithms and operations:
 * - `digest`: SHA-1, SHA-256, SHA-384, SHA-512.
 * - HMAC: `generateKey`, `importKey`/`exportKey` (`raw`, `jwk`), `sign`, `verify`.
 * - HKDF, PBKDF2: `importKey` (`raw`), `deriveBits`, `deriveKey`.
 * - AES-GCM: `generateKey`, `importKey`/`exportKey` (`raw`, `jwk`), `encrypt`, `decrypt`, and
 *   `wrapKey`/`unwrapKey` through them.
 * - ECDSA (P-256, P-384): `generateKey`, `importKey`/`exportKey` (`raw` public, `jwk`), `sign`,
 *   `verify`.
 * - Ed25519: `generateKey`, `importKey`/`exportKey` (`raw` public, `jwk`), `sign`, `verify`.
 * - X25519: `generateKey`, `importKey`/`exportKey` (`raw` public, `jwk`), `deriveBits`, `deriveKey`.
 *
 * Everything else (RSA, ECDH on P-curves, AES-CBC/CTR/KW, P-521, the `spki` and `pkcs8` formats)
 * rejects with `NotSupportedError`.
 *
 * Spec deviations:
 * - `CryptoKey` is not `[Serializable]`: `structuredClone` and `postMessage` can't copy keys.
 * - ECDSA signatures use deterministic nonces (RFC 6979), which the spec permits.
 * - An HMAC key generated with a `length` that is not a multiple of 8 has `length` rounded up to
 *   whole bytes of random material; `algorithm.length` reports the requested length.
 * - A `JsonWebKey` is read as given rather than converted to a fresh dictionary first.
 * - `importKey`, `exportKey` and `generateKey` have overloads that narrow the key data and result
 *   by format or algorithm, as TypeScript's DOM library declares them, in addition to the spec's
 *   signatures with unions.
 *
 * Non-standard additions:
 * - `disposeCryptoKey()`; see its documentation for why it exists.
 */
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  describeKey,
  digest as componentDigest,
  ecdsaSign,
  ecdsaVerify,
  ed25519Sign,
  ed25519Verify,
  exportJwk as componentExportJwk,
  exportRaw as componentExportRaw,
  freeKey,
  generatePrivate,
  generateSecret,
  hkdfDerive,
  hmacSign,
  hmacVerify,
  importJwk,
  importPublicRaw,
  importSecret,
  pbkdf2Derive,
  publicKey as componentPublicKey,
  x25519Derive,
} from "jco:wintertc/crypto@0.1.0";
import type {
  BytesOutcome,
  JwkMaterial,
  JwkOutcome,
  KeyOutcome,
  VerifyOutcome,
} from "jco:wintertc/crypto@0.1.0";

import { fillRandom } from "./internal/random.js";
import { DOMException } from "./dom-exception.js";
import { checkArgumentCount, toDOMString, toDouble } from "./internal/webidl.js";
import { Utf8Decoder, utf8Encode } from "./internal/utf8.js";

/** The kind of a key. */
export type KeyType = "public" | "private" | "secret";

/** What a key may be used for. */
export type KeyUsage =
  | "encrypt"
  | "decrypt"
  | "sign"
  | "verify"
  | "deriveKey"
  | "deriveBits"
  | "wrapKey"
  | "unwrapKey";

/** A key import or export format. */
export type KeyFormat = "raw" | "spki" | "pkcs8" | "jwk";

/** Bytes passed in: an `ArrayBuffer` or a view of one. */
export type BufferSource = ArrayBufferView | ArrayBuffer;

/** The `Algorithm` dictionary. */
export interface Algorithm {
  name: string;
}

/** An algorithm name, or a dictionary with its parameters. */
export type AlgorithmIdentifier = Algorithm | string;

/** An algorithm identifier for a hash function, such as `"SHA-256"`. */
export type HashAlgorithmIdentifier = AlgorithmIdentifier;

/** The `KeyAlgorithm` dictionary. */
export interface KeyAlgorithm {
  name: string;
}

/** The `HmacImportParams` dictionary. */
export interface HmacImportParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
  length?: number;
}

/** The `HmacKeyGenParams` dictionary. */
export interface HmacKeyGenParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
  length?: number;
}

/** The `HmacKeyAlgorithm` dictionary. */
export interface HmacKeyAlgorithm extends KeyAlgorithm {
  hash: KeyAlgorithm;
  length: number;
}

/** The `AesKeyGenParams` dictionary. */
export interface AesKeyGenParams extends Algorithm {
  length: number;
}

/** The `AesDerivedKeyParams` dictionary. */
export interface AesDerivedKeyParams extends Algorithm {
  length: number;
}

/** The `AesKeyAlgorithm` dictionary. */
export interface AesKeyAlgorithm extends KeyAlgorithm {
  length: number;
}

/** The `AesGcmParams` dictionary. */
export interface AesGcmParams extends Algorithm {
  iv: BufferSource;
  additionalData?: BufferSource;
  tagLength?: number;
}

/** The `HkdfParams` dictionary. */
export interface HkdfParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
  salt: BufferSource;
  info: BufferSource;
}

/** The `Pbkdf2Params` dictionary. */
export interface Pbkdf2Params extends Algorithm {
  salt: BufferSource;
  iterations: number;
  hash: HashAlgorithmIdentifier;
}

/** The `EcKeyGenParams` dictionary. */
export interface EcKeyGenParams extends Algorithm {
  namedCurve: string;
}

/** The `EcKeyImportParams` dictionary. */
export interface EcKeyImportParams extends Algorithm {
  namedCurve: string;
}

/** The `EcKeyAlgorithm` dictionary. */
export interface EcKeyAlgorithm extends KeyAlgorithm {
  namedCurve: string;
}

/** The `EcdsaParams` dictionary. */
export interface EcdsaParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
}

/** The `EcdhKeyDeriveParams` dictionary, also used by X25519. */
export interface EcdhKeyDeriveParams extends Algorithm {
  public: CryptoKey;
}

/** The `CryptoKeyPair` dictionary. */
export interface CryptoKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** The `RsaOtherPrimesInfo` dictionary. */
export interface RsaOtherPrimesInfo {
  r?: string;
  d?: string;
  t?: string;
}

/** The `JsonWebKey` dictionary. */
export interface JsonWebKey {
  kty?: string;
  use?: string;
  key_ops?: string[];
  alg?: string;
  ext?: boolean;
  crv?: string;
  x?: string;
  y?: string;
  d?: string;
  n?: string;
  e?: string;
  p?: string;
  q?: string;
  dp?: string;
  dq?: string;
  qi?: string;
  oth?: RsaOtherPrimesInfo[];
  k?: string;
}

/**
 * The members of the algorithm dictionaries this implementation reads, as untyped code may pass
 * them. Every `Algorithm` is assignable to it.
 */
interface AlgorithmMembers extends Algorithm {
  hash?: unknown;
  length?: unknown;
  namedCurve?: unknown;
  iv?: unknown;
  additionalData?: unknown;
  tagLength?: unknown;
  salt?: unknown;
  info?: unknown;
  iterations?: unknown;
  public?: unknown;
}

/** A key's [[algorithm]] internal slot: the registered names and lengths it was created with. */
interface AlgorithmSlot {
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
function algorithmObject(slot: AlgorithmSlot): KeyAlgorithm {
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
class CryptoKeyState {
  readonly type: KeyType;
  readonly extractable: boolean;
  readonly algorithm: AlgorithmSlot;
  readonly usages: KeyUsage[];
  /** The component's key handle; 0 once the material has been freed. */
  handle: number;
  /** The object `CryptoKey.algorithm` returns. */
  readonly algorithmCached: KeyAlgorithm;
  /** The array `CryptoKey.usages` returns. */
  readonly usagesCached: KeyUsage[];

  /**
   * @param type - The key type.
   * @param extractable - Whether the key can be exported.
   * @param algorithm - The key's algorithm.
   * @param usages - The normalized usages.
   * @param handle - The component's key handle.
   */
  constructor(
    type: KeyType,
    extractable: boolean,
    algorithm: AlgorithmSlot,
    usages: KeyUsage[],
    handle: number,
  ) {
    this.type = type;
    this.extractable = extractable;
    this.algorithm = algorithm;
    this.usages = usages;
    this.handle = handle;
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
function stateOf(key: CryptoKey): CryptoKeyState {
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
function isCryptoKey(value: unknown): value is CryptoKey {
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

/** Frees the material of keys that are garbage collected; created with the first key. */
let keyRegistry: FinalizationRegistry<number> | null = null;

/**
 * The registry that frees collected keys' material.
 *
 * @returns The registry, or `null` when the engine has no `FinalizationRegistry`.
 */
function registry(): FinalizationRegistry<number> | null {
  if (keyRegistry === null && typeof FinalizationRegistry === "function") {
    keyRegistry = new FinalizationRegistry<number>((handle: number): void => freeKey(handle));
  }
  return keyRegistry;
}

// ---------------------------------------------------------------------------
// Errors and conversions
// ---------------------------------------------------------------------------

/**
 * A `DOMException` with `name`.
 *
 * @param name - The error name, such as `"DataError"`.
 * @param message - The message.
 * @returns The exception.
 */
function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

/**
 * The exception for a failure reported by the component.
 *
 * @param name - The `DOMException` name the component chose.
 * @param message - The message.
 * @returns The exception to throw.
 */
function fromComponent(name: string, message: string): DOMException {
  return domError(name === "" ? "OperationError" : name, message);
}

/**
 * Unwrap a component byte outcome.
 *
 * @param outcome - The outcome.
 * @returns The bytes.
 * @throws The failure as a `DOMException`.
 */
function bytesOf(outcome: BytesOutcome): Uint8Array {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.value;
}

/**
 * Unwrap a component key outcome.
 *
 * @param outcome - The outcome.
 * @returns The key handle.
 * @throws The failure as a `DOMException`.
 */
function keyOf(outcome: KeyOutcome): number {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.handle;
}

/**
 * Unwrap a component verification outcome.
 *
 * @param outcome - The outcome.
 * @returns Whether the signature is valid.
 * @throws The failure as a `DOMException`.
 */
function validOf(outcome: VerifyOutcome): boolean {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.valid;
}

/**
 * Unwrap a component JWK outcome.
 *
 * @param outcome - The outcome.
 * @returns The JWK material members; absent ones are empty strings.
 * @throws The failure as a `DOMException`.
 */
function jwkOf(outcome: JwkOutcome): JwkMaterial {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.material;
}

/**
 * The length in bits of a secret key in the component.
 *
 * @param handle - The key handle.
 * @returns The length.
 */
function secretBits(handle: number): number {
  return describeKey(handle).lengthBits;
}

/**
 * Free a key handle and return `error`, for failures after the component created a key.
 *
 * @param handle - The key handle.
 * @param error - The error to throw.
 * @returns `error`.
 */
function freeing(handle: number, error: Error): Error {
  freeKey(handle);
  return error;
}

/**
 * Copy the bytes of a buffer source, as the spec does when a method is called.
 *
 * @param source - An `ArrayBuffer` or `ArrayBufferView`; other values from untyped code throw.
 * @param what - What the bytes are, for the error message.
 * @returns A copy of the bytes.
 * @throws `TypeError` if `source` is neither.
 */
function copyBytes(source: unknown, what: string): Uint8Array {
  const value = source;

  // A detached buffer has no bytes: its length reads as 0, and the copy is empty.
  if (value instanceof ArrayBuffer) {
    return value.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    if (typeof SharedArrayBuffer !== "undefined" && value.buffer instanceof SharedArrayBuffer) {
      throw new TypeError(`${what} must not be backed by a SharedArrayBuffer`);
    }
    if (value.byteLength === 0) {
      return new Uint8Array(0);
    }
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  throw new TypeError(`${what} is not a BufferSource`);
}

/**
 * An `ArrayBuffer` holding a copy of `bytes`.
 *
 * @param bytes - The bytes.
 * @returns The buffer.
 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * WebIDL `[EnforceRange]` conversion to an unsigned integer type.
 *
 * @param value - The value.
 * @param max - The type's largest value.
 * @param what - The member name, for the error message.
 * @returns The integer.
 * @throws `TypeError` for a symbol or a bigint, or if the value is not finite or out of range.
 */
function enforceRange(value: unknown, max: number, what: string): number {
  const integer = Math.trunc(toDouble(value, what));
  if (integer < 0 || integer > max) {
    throw new TypeError(`${what} is out of range`);
  }
  return integer;
}

/** The largest `unsigned long`. */
const UNSIGNED_LONG_MAX = 4294967295;

// ---------------------------------------------------------------------------
// Algorithm normalization
// ---------------------------------------------------------------------------

/** An operation that algorithms register for. */
type Operation =
  | "digest"
  | "generateKey"
  | "importKey"
  | "exportKey"
  | "sign"
  | "verify"
  | "encrypt"
  | "decrypt"
  | "deriveBits"
  | "getKeyLength"
  | "wrapKey"
  | "unwrapKey";

/**
 * The algorithms registered for an operation, with their registered names.
 *
 * @param op - The operation.
 * @returns Registered algorithm names.
 */
function registered(op: Operation): string[] {
  switch (op) {
    case "digest":
      return ["SHA-1", "SHA-256", "SHA-384", "SHA-512"];
    case "generateKey":
      return ["HMAC", "AES-GCM", "ECDSA", "Ed25519", "X25519"];
    case "importKey":
      return ["HMAC", "AES-GCM", "HKDF", "PBKDF2", "ECDSA", "Ed25519", "X25519"];
    case "exportKey":
      return ["HMAC", "AES-GCM", "ECDSA", "Ed25519", "X25519"];
    case "sign":
    case "verify":
      return ["HMAC", "ECDSA", "Ed25519"];
    case "encrypt":
    case "decrypt":
      return ["AES-GCM"];
    case "deriveBits":
      return ["HKDF", "PBKDF2", "X25519"];
    case "getKeyLength":
      return ["HMAC", "AES-GCM", "HKDF", "PBKDF2"];
    default:
      return [];
  }
}

/**
 * The registered name matching `name` ASCII case-insensitively.
 *
 * @param op - The operation.
 * @param name - The name given.
 * @returns The registered name, or `null`.
 */
function lookupName(op: Operation, name: string): string | null {
  const lower = asciiLowercase(name);
  const names = registered(op);
  for (let i = 0; i < names.length; i++) {
    const candidate = names[i];
    if (candidate !== undefined && asciiLowercase(candidate) === lower) {
      return candidate;
    }
  }
  return null;
}

/**
 * ASCII lowercase, leaving other characters alone.
 *
 * @param text - The text.
 * @returns The lowercased text.
 */
function asciiLowercase(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code >= 0x41 && code <= 0x5a ? text.charAt(i).toLowerCase() : text.charAt(i);
  }
  return out;
}

/** A normalized algorithm: the registered name and the converted dictionary members. */
class Normalized {
  name: string;
  hash: string | null = null;
  length: number | null = null;
  namedCurve: string | null = null;
  iv: Uint8Array | null = null;
  additionalData: Uint8Array | null = null;
  tagLength: number | null = null;
  salt: Uint8Array | null = null;
  info: Uint8Array | null = null;
  iterations: number | null = null;
  publicKey: CryptoKey | null = null;

  /** @param name - The registered algorithm name. */
  constructor(name: string) {
    this.name = name;
  }
}

/**
 * The `TypeError` for a missing required dictionary member.
 *
 * @param member - The member name.
 * @returns The error to throw.
 */
function missing(member: string): TypeError {
  return new TypeError(`Missing required member "${member}" in algorithm`);
}

/**
 * The algorithm name of an `AlgorithmIdentifier`, converted as WebIDL converts the union
 * `(object or DOMString)`: an object is read as an `Algorithm` dictionary, anything else is
 * converted to a string.
 *
 * @param algorithm - The identifier, any value from untyped code.
 * @returns The name given.
 * @throws `TypeError` if a dictionary has no `name`, or for a symbol.
 */
function algorithmName(algorithm: unknown): string {
  if ((typeof algorithm === "object" && algorithm !== null) || typeof algorithm === "function") {
    const name: unknown = Reflect.get(algorithm, "name");
    if (name === undefined) {
      throw missing("name");
    }
    return toDOMString(name);
  }
  return toDOMString(algorithm);
}

/**
 * Normalize a hash algorithm identifier (the spec's normalization with op `digest`).
 *
 * @param hash - The identifier: a `HashAlgorithmIdentifier`, or any value from untyped code.
 * @returns The registered hash name.
 */
function normalizeHash(hash: unknown): string {
  const name = algorithmName(hash);
  const found = lookupName("digest", name);
  if (found === null) {
    throw domError("NotSupportedError", `Unrecognized hash algorithm "${name}"`);
  }
  return found;
}

/**
 * The spec's "normalize an algorithm": find the registered algorithm for `op` and convert the
 * members its dictionary type requires or allows.
 *
 * @param op - The operation.
 * @param algorithm - The identifier given.
 * @returns The normalized algorithm.
 * @throws `NotSupportedError` for unknown algorithms, `TypeError` for missing members.
 */
function normalize(op: Operation, algorithm: AlgorithmIdentifier): Normalized {
  const given = algorithmName(algorithm);
  const name = lookupName(op, given);
  if (name === null) {
    throw domError("NotSupportedError", `Unrecognized algorithm "${given}" for ${op}`);
  }
  const result = new Normalized(name);

  // Convert the members of the dictionary type registered for (op, name). A string identifier
  // is the dictionary `{ name }`, so members its dictionary type requires are missing from it.
  const params: AlgorithmMembers = typeof algorithm === "string" ? { name: given } : algorithm;
  const needHash = (): void => {
    if (params.hash === undefined) {
      throw missing("hash");
    }
    result.hash = normalizeHash(params.hash);
  };
  const optionalLength = (max: number): void => {
    if (params.length !== undefined) {
      result.length = enforceRange(params.length, max, "length");
    }
  };
  const requiredLength = (max: number): void => {
    if (params.length === undefined) {
      throw missing("length");
    }
    result.length = enforceRange(params.length, max, "length");
  };
  const needCurve = (): void => {
    if (params.namedCurve === undefined) {
      throw missing("namedCurve");
    }
    result.namedCurve = String(params.namedCurve);
  };

  if (name === "HMAC" && (op === "generateKey" || op === "importKey" || op === "getKeyLength")) {
    needHash();
    optionalLength(UNSIGNED_LONG_MAX);
  } else if (name === "AES-GCM" && (op === "generateKey" || op === "getKeyLength")) {
    requiredLength(65535);
  } else if (name === "AES-GCM" && (op === "encrypt" || op === "decrypt")) {
    if (params.additionalData !== undefined) {
      result.additionalData = copyBytes(params.additionalData, "additionalData");
    }
    if (params.iv === undefined) {
      throw missing("iv");
    }
    result.iv = copyBytes(params.iv, "iv");
    if (params.tagLength !== undefined) {
      result.tagLength = enforceRange(params.tagLength, 255, "tagLength");
    }
  } else if (name === "ECDSA" && (op === "generateKey" || op === "importKey")) {
    needCurve();
  } else if (name === "ECDSA" && (op === "sign" || op === "verify")) {
    needHash();
  } else if (name === "HKDF" && op === "deriveBits") {
    needHash();
    if (params.info === undefined) {
      throw missing("info");
    }
    result.info = copyBytes(params.info, "info");
    if (params.salt === undefined) {
      throw missing("salt");
    }
    result.salt = copyBytes(params.salt, "salt");
  } else if (name === "PBKDF2" && op === "deriveBits") {
    needHash();
    if (params.iterations === undefined) {
      throw missing("iterations");
    }
    result.iterations = enforceRange(params.iterations, UNSIGNED_LONG_MAX, "iterations");
    if (params.salt === undefined) {
      throw missing("salt");
    }
    result.salt = copyBytes(params.salt, "salt");
  } else if (name === "X25519" && op === "deriveBits") {
    if (params.public === undefined) {
      throw missing("public");
    }
    if (!isCryptoKey(params.public)) {
      throw new TypeError("public is not a CryptoKey");
    }
    result.publicKey = params.public;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Usages, hashes and curves
// ---------------------------------------------------------------------------

/** Every key usage, in the spec's order. */
const ALL_USAGES: KeyUsage[] = [
  "encrypt",
  "decrypt",
  "sign",
  "verify",
  "deriveKey",
  "deriveBits",
  "wrapKey",
  "unwrapKey",
];

/**
 * Usage values the Modern Algorithms draft adds to the `KeyUsage` enum. They are valid enum values
 * (so they are a `SyntaxError` for these algorithms, not a `TypeError`), but no supported
 * algorithm allows them.
 */
const DRAFT_USAGES: string[] = [
  "encapsulateKey",
  "encapsulateBits",
  "decapsulateKey",
  "decapsulateBits",
];

/**
 * Whether a value is one of the `KeyUsage` values this implementation supports.
 *
 * @param value - The value.
 * @returns `true` for a `KeyUsage`.
 */
function isKeyUsage(value: unknown): value is KeyUsage {
  for (let i = 0; i < ALL_USAGES.length; i++) {
    if (ALL_USAGES[i] === value) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and normalize key usages: deduplicated, in the spec's order.
 *
 * @param keyUsages - The usages given: any iterable.
 * @returns The normalized usages.
 * @throws `TypeError` for a value that isn't iterable or an element that isn't a `KeyUsage`.
 */
function normalizeUsages(keyUsages: Iterable<KeyUsage>): KeyUsage[] {
  const given: unknown = keyUsages;
  if (
    typeof given !== "object" ||
    given === null ||
    typeof Reflect.get(given, Symbol.iterator) !== "function"
  ) {
    throw new TypeError("keyUsages is not iterable");
  }

  // WebIDL `sequence<KeyUsage>`: iterate, convert each value to a string and check the enum.
  const usages: KeyUsage[] = [];
  for (const value of keyUsages) {
    const usage = toDOMString(value);
    if (!isKeyUsage(usage) && DRAFT_USAGES.indexOf(usage) < 0) {
      throw new TypeError(`"${usage}" is not a valid key usage`);
    }
    usages.push(usage as KeyUsage);
  }

  // Draft usages stay in the list, after the others, so the algorithm's usage check rejects them.
  const normalized = ALL_USAGES.filter((usage) => usages.indexOf(usage) >= 0);
  for (let i = 0; i < usages.length; i++) {
    const usage = usages[i];
    if (usage !== undefined && DRAFT_USAGES.indexOf(usage) >= 0 && normalized.indexOf(usage) < 0) {
      normalized.push(usage);
    }
  }
  return normalized;
}

/**
 * Throw a `SyntaxError` if `usages` has a value outside `allowed`.
 *
 * @param usages - The usages requested.
 * @param allowed - The usages the key type supports.
 */
function checkUsages(usages: KeyUsage[], allowed: KeyUsage[]): void {
  for (let i = 0; i < usages.length; i++) {
    const usage = usages[i];
    if (usage !== undefined && allowed.indexOf(usage) < 0) {
      throw domError("SyntaxError", `Usage "${usage}" is not valid for this key`);
    }
  }
}

/**
 * The usages in both lists, in the order of `usages`.
 *
 * @param usages - The usages requested.
 * @param allowed - The usages the key supports.
 * @returns The intersection.
 */
function intersect(usages: KeyUsage[], allowed: KeyUsage[]): KeyUsage[] {
  return usages.filter((usage) => allowed.indexOf(usage) >= 0);
}

/**
 * The block size of a hash in bits, the default HMAC key length.
 *
 * @param name - The registered hash name.
 * @returns The block size in bits.
 */
function blockSizeBits(name: string): number {
  return name === "SHA-384" || name === "SHA-512" ? 1024 : 512;
}

/**
 * The output size of a hash in bits.
 *
 * @param name - The registered hash name.
 * @returns The digest size in bits.
 */
function hashBits(name: string): number {
  switch (name) {
    case "SHA-1":
      return 160;
    case "SHA-256":
      return 256;
    case "SHA-384":
      return 384;
    default:
      return 512;
  }
}

/**
 * The JWK `alg` of an HMAC key with the hash `name`.
 *
 * @param name - The registered hash name.
 * @returns The JWK algorithm name.
 */
function hmacJwkAlg(name: string): string {
  switch (name) {
    case "SHA-1":
      return "HS1";
    case "SHA-256":
      return "HS256";
    case "SHA-384":
      return "HS384";
    default:
      return "HS512";
  }
}

/**
 * Whether the component supports a NIST curve.
 *
 * @param namedCurve - The curve name.
 * @returns True for `"P-256"` and `"P-384"`.
 */
function isSupportedCurve(namedCurve: string): boolean {
  return namedCurve === "P-256" || namedCurve === "P-384";
}

/**
 * A fresh 32-byte seed from `wasi:random/random`.
 *
 * @returns The seed.
 */
function randomSeed(): Uint8Array {
  const seed = new Uint8Array(32);
  fillRandom(seed);
  return seed;
}

/**
 * Create a `CryptoKey`.
 *
 * @param type - The key type.
 * @param extractable - Whether it can be exported.
 * @param algorithm - Its algorithm.
 * @param usages - Its normalized usages.
 * @param handle - The component's key handle.
 * @returns The key, whose material is freed when it is garbage collected.
 */
function makeKey(
  type: KeyType,
  extractable: boolean,
  algorithm: AlgorithmSlot,
  usages: KeyUsage[],
  handle: number,
): CryptoKey {
  const state = new CryptoKeyState(type, extractable, algorithm, usages, handle);
  pendingState = state;
  const key = new CryptoKey();
  registry()?.register(key, handle, state);
  return key;
}

/**
 * The algorithm of a key without parameters.
 *
 * @param name - The registered name.
 * @returns The key algorithm.
 */
function plainAlgorithm(name: string): AlgorithmSlot {
  return { name };
}

/**
 * The key algorithm of an HMAC key.
 *
 * @param hash - The registered hash name.
 * @param length - The key length in bits.
 * @returns The key algorithm.
 */
function hmacAlgorithm(hash: string, length: number): AlgorithmSlot {
  return { name: "HMAC", length, hash };
}

/**
 * The key algorithm of an AES-GCM key.
 *
 * @param length - The key length in bits.
 * @returns The key algorithm.
 */
function aesAlgorithm(length: number): AlgorithmSlot {
  return { name: "AES-GCM", length };
}

/**
 * The key algorithm of an ECDSA key.
 *
 * @param namedCurve - The curve name.
 * @returns The key algorithm.
 */
function ecAlgorithm(namedCurve: string): AlgorithmSlot {
  return { name: "ECDSA", namedCurve };
}

// ---------------------------------------------------------------------------
// JWK checks
// ---------------------------------------------------------------------------

/**
 * The checks every JWK import makes on `use`, `key_ops` and `ext`.
 *
 * @param jwk - The key.
 * @param use - The `use` value this key type allows.
 * @param usages - The usages requested.
 * @param extractable - Whether the key is to be extractable.
 * @throws `DataError` when a check fails.
 */
function checkJwkCommon(
  jwk: JsonWebKey,
  use: string,
  usages: KeyUsage[],
  extractable: boolean,
): void {
  if (usages.length > 0 && jwk.use !== undefined && jwk.use !== use) {
    throw domError("DataError", `JWK "use" must be "${use}"`);
  }
  const ops = jwk.key_ops;
  if (ops !== undefined) {
    if (!Array.isArray(ops)) {
      throw domError("DataError", 'JWK "key_ops" must be an array');
    }
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op === undefined || ops.indexOf(op) !== i) {
        throw domError("DataError", 'JWK "key_ops" has duplicates');
      }
    }
    for (let i = 0; i < usages.length; i++) {
      const usage = usages[i];
      if (usage !== undefined && ops.indexOf(usage) < 0) {
        throw domError("DataError", `JWK "key_ops" does not allow "${usage}"`);
      }
    }
  }
  if (jwk.ext === false && extractable) {
    throw domError("DataError", "JWK is not extractable");
  }
}

/**
 * The key-material members of a JWK, for the component.
 *
 * @param jwk - The key.
 * @returns The members.
 */
function jwkMaterial(jwk: JsonWebKey): JwkMaterial {
  return {
    k: jwk.k === undefined ? "" : String(jwk.k),
    x: jwk.x === undefined ? "" : String(jwk.x),
    y: jwk.y === undefined ? "" : String(jwk.y),
    d: jwk.d === undefined ? "" : String(jwk.d),
  };
}

/**
 * The `key_ops` and `ext` members every JWK export sets.
 *
 * @param jwk - The JWK being built.
 * @param key - The key exported.
 */
function finishJwk(jwk: JsonWebKey, key: CryptoKey): void {
  const state = stateOf(key);
  jwk.key_ops = state.usages.slice();
  jwk.ext = state.extractable;
}

// ---------------------------------------------------------------------------
// Per-algorithm key import, generation and export
// ---------------------------------------------------------------------------

/** A raw or JWK key to import. */
class KeyInput {
  readonly raw: Uint8Array | null;
  readonly jwk: JsonWebKey | null;

  /**
   * @param raw - The bytes, for every format but `jwk`.
   * @param jwk - The key, for `jwk`.
   */
  constructor(raw: Uint8Array | null, jwk: JsonWebKey | null) {
    this.raw = raw;
    this.jwk = jwk;
  }
}

/**
 * Throw `NotSupportedError` for the `spki` and `pkcs8` formats, which aren't implemented.
 *
 * @param format - The format.
 */
function rejectDerFormats(format: KeyFormat): void {
  if (format === "spki" || format === "pkcs8") {
    throw domError("NotSupportedError", `Format "${format}" is not supported`);
  }
}

/**
 * Import an HMAC key.
 *
 * @param format - The format.
 * @param input - The key data.
 * @param alg - The normalized algorithm.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importHmac(
  format: KeyFormat,
  input: KeyInput,
  alg: Normalized,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  if (alg.length === 0) {
    throw domError("DataError", "length must not be zero");
  }
  checkUsages(usages, ["sign", "verify"]);
  const hash = alg.hash ?? "SHA-256";
  let handle: number;
  if (format === "raw" && input.raw !== null) {
    handle = keyOf(importSecret(input.raw, extractable));
  } else if (format === "jwk" && input.jwk !== null) {
    const jwk = input.jwk;
    if (jwk.kty !== "oct") {
      throw domError("DataError", 'JWK "kty" must be "oct"');
    }
    if (jwk.k === undefined) {
      throw domError("DataError", 'JWK "k" is missing');
    }
    handle = keyOf(importJwk("", jwkMaterial(jwk), false, extractable));
    if (jwk.alg !== undefined && jwk.alg !== hmacJwkAlg(hash)) {
      throw freeing(handle, domError("DataError", 'JWK "alg" does not match the hash'));
    }
    try {
      checkJwkCommon(jwk, "sig", usages, extractable);
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      throw freeing(handle, error);
    }
  } else {
    rejectDerFormats(format);
    throw domError("NotSupportedError", `Format "${format}" is not supported for HMAC`);
  }
  const dataBits = secretBits(handle);
  if (dataBits === 0) {
    throw freeing(handle, domError("DataError", "HMAC key must not be empty"));
  }
  let length = dataBits;
  if (alg.length !== null) {
    if (alg.length > dataBits || alg.length <= dataBits - 8) {
      throw freeing(handle, domError("DataError", "length does not match the key data"));
    }
    length = alg.length;
  }
  return makeKey("secret", extractable, hmacAlgorithm(hash, length), usages, handle);
}

/**
 * The JWK `alg` of an AES-GCM key of `bits` bits.
 *
 * @param bits - The key length.
 * @returns The JWK algorithm name.
 */
function aesJwkAlg(bits: number): string {
  return `A${String(bits)}GCM`;
}

/**
 * Import an AES-GCM key.
 *
 * @param format - The format.
 * @param input - The key data.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importAes(
  format: KeyFormat,
  input: KeyInput,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  checkUsages(usages, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
  let handle: number;
  if (format === "raw" && input.raw !== null) {
    handle = keyOf(importSecret(input.raw, extractable));
  } else if (format === "jwk" && input.jwk !== null) {
    const jwk = input.jwk;
    if (jwk.kty !== "oct") {
      throw domError("DataError", 'JWK "kty" must be "oct"');
    }
    if (jwk.k === undefined) {
      throw domError("DataError", 'JWK "k" is missing');
    }
    handle = keyOf(importJwk("", jwkMaterial(jwk), false, extractable));
    const bits = secretBits(handle);
    if (jwk.alg !== undefined && jwk.alg !== aesJwkAlg(bits)) {
      throw freeing(handle, domError("DataError", 'JWK "alg" does not match the key length'));
    }
    try {
      checkJwkCommon(jwk, "enc", usages, extractable);
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      throw freeing(handle, error);
    }
  } else {
    rejectDerFormats(format);
    throw domError("NotSupportedError", `Format "${format}" is not supported for AES-GCM`);
  }
  const bits = secretBits(handle);
  if (bits !== 128 && bits !== 192 && bits !== 256) {
    throw freeing(handle, domError("DataError", "AES key must be 128, 192 or 256 bits"));
  }
  return makeKey("secret", extractable, aesAlgorithm(bits), usages, handle);
}

/**
 * Import an HKDF or PBKDF2 key (raw only, never extractable).
 *
 * @param name - `"HKDF"` or `"PBKDF2"`.
 * @param format - The format.
 * @param input - The key data.
 * @param extractable - Must be false.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importKdf(
  name: string,
  format: KeyFormat,
  input: KeyInput,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  if (format !== "raw" || input.raw === null) {
    throw domError("NotSupportedError", `${name} keys can only be imported as raw`);
  }
  checkUsages(usages, ["deriveKey", "deriveBits"]);
  if (extractable) {
    throw domError("SyntaxError", `${name} keys cannot be extractable`);
  }
  return makeKey(
    "secret",
    false,
    plainAlgorithm(name),
    usages,
    keyOf(importSecret(input.raw, false)),
  );
}

/**
 * Import an ECDSA key.
 *
 * @param format - The format.
 * @param input - The key data.
 * @param alg - The normalized algorithm.
 * @param extractable - Whether a private key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importEcdsa(
  format: KeyFormat,
  input: KeyInput,
  alg: Normalized,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  const namedCurve = alg.namedCurve ?? "";
  if (format === "raw" && input.raw !== null) {
    checkUsages(usages, ["verify"]);
    if (!isSupportedCurve(namedCurve)) {
      throw domError("NotSupportedError", `Curve "${namedCurve}" is not supported`);
    }
    const handle = keyOf(importPublicRaw(namedCurve, input.raw));
    return makeKey("public", extractable, ecAlgorithm(namedCurve), usages, handle);
  }
  if (format !== "jwk" || input.jwk === null) {
    // The usage checks come before parsing, so they still apply to the unsupported formats.
    checkUsages(usages, format === "pkcs8" ? ["sign"] : ["verify"]);
    rejectDerFormats(format);
    throw domError("NotSupportedError", `Format "${format}" is not supported for ECDSA`);
  }
  const jwk = input.jwk;
  const isPrivate = jwk.d !== undefined;
  checkUsages(usages, isPrivate ? ["sign"] : ["verify"]);
  if (jwk.kty !== "EC") {
    throw domError("DataError", 'JWK "kty" must be "EC"');
  }
  checkJwkCommon(jwk, "sig", usages, extractable);
  if (jwk.crv !== namedCurve) {
    throw domError("DataError", 'JWK "crv" does not match namedCurve');
  }
  if (!isSupportedCurve(namedCurve)) {
    if (namedCurve === "P-521") {
      throw domError("NotSupportedError", 'Curve "P-521" is not supported');
    }
    throw domError("DataError", `Unknown curve "${namedCurve}"`);
  }
  if (jwk.alg !== undefined) {
    const algCurve =
      jwk.alg === "ES256"
        ? "P-256"
        : jwk.alg === "ES384"
          ? "P-384"
          : jwk.alg === "ES512"
            ? "P-521"
            : null;
    if (algCurve !== namedCurve) {
      throw domError("DataError", 'JWK "alg" does not match the curve');
    }
  }
  if (jwk.x === undefined || jwk.y === undefined) {
    throw domError("DataError", 'JWK "x" or "y" is missing');
  }
  const handle = keyOf(importJwk(namedCurve, jwkMaterial(jwk), isPrivate, extractable));
  return makeKey(
    isPrivate ? "private" : "public",
    extractable,
    ecAlgorithm(namedCurve),
    usages,
    handle,
  );
}

/**
 * Import an Ed25519 or X25519 key.
 *
 * @param name - `"Ed25519"` or `"X25519"`.
 * @param format - The format.
 * @param input - The key data.
 * @param extractable - Whether a private key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importOkp(
  name: string,
  format: KeyFormat,
  input: KeyInput,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  const signing = name === "Ed25519";
  const privateUsages: KeyUsage[] = signing ? ["sign"] : ["deriveKey", "deriveBits"];
  const publicUsages: KeyUsage[] = signing ? ["verify"] : [];
  if (format === "raw" && input.raw !== null) {
    checkUsages(usages, publicUsages);
    return makeKey(
      "public",
      extractable,
      plainAlgorithm(name),
      usages,
      keyOf(importPublicRaw(name, input.raw)),
    );
  }
  if (format !== "jwk" || input.jwk === null) {
    // The usage checks come before parsing, so they still apply to the unsupported formats.
    checkUsages(usages, format === "pkcs8" ? privateUsages : publicUsages);
    rejectDerFormats(format);
    throw domError("NotSupportedError", `Format "${format}" is not supported for ${name}`);
  }
  const jwk = input.jwk;
  const isPrivate = jwk.d !== undefined;
  checkUsages(usages, isPrivate ? privateUsages : publicUsages);
  if (jwk.kty !== "OKP") {
    throw domError("DataError", 'JWK "kty" must be "OKP"');
  }
  if (jwk.crv !== name) {
    throw domError("DataError", `JWK "crv" must be "${name}"`);
  }
  if (signing && jwk.alg !== undefined && jwk.alg !== "Ed25519" && jwk.alg !== "EdDSA") {
    throw domError("DataError", 'JWK "alg" must be "Ed25519" or "EdDSA"');
  }
  checkJwkCommon(jwk, signing ? "sig" : "enc", usages, extractable);
  if (jwk.x === undefined) {
    throw domError("DataError", 'JWK "x" is missing');
  }
  const handle = keyOf(importJwk(name, jwkMaterial(jwk), isPrivate, extractable));
  return makeKey(
    isPrivate ? "private" : "public",
    extractable,
    plainAlgorithm(name),
    usages,
    handle,
  );
}

/**
 * Import a key of any supported algorithm.
 *
 * @param format - The format.
 * @param input - The key data.
 * @param alg - The algorithm normalized for `importKey`.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importAny(
  format: KeyFormat,
  input: KeyInput,
  alg: Normalized,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  let key: CryptoKey;
  switch (alg.name) {
    case "HMAC":
      key = importHmac(format, input, alg, extractable, usages);
      break;
    case "AES-GCM":
      key = importAes(format, input, extractable, usages);
      break;
    case "HKDF":
    case "PBKDF2":
      key = importKdf(alg.name, format, input, extractable, usages);
      break;
    case "ECDSA":
      key = importEcdsa(format, input, alg, extractable, usages);
      break;
    default:
      key = importOkp(alg.name, format, input, extractable, usages);
      break;
  }
  const state = stateOf(key);
  if ((state.type === "secret" || state.type === "private") && usages.length === 0) {
    disposeKeyState(state);
    throw domError("SyntaxError", "Usages must not be empty for a secret or private key");
  }
  return key;
}

/**
 * Generate a symmetric key.
 *
 * @param alg - The algorithm normalized for `generateKey`.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function generateSecretKey(alg: Normalized, extractable: boolean, usages: KeyUsage[]): CryptoKey {
  let algorithm: AlgorithmSlot;
  let bits: number;
  if (alg.name === "HMAC") {
    checkUsages(usages, ["sign", "verify"]);
    const hash = alg.hash ?? "SHA-256";
    if (alg.length === 0) {
      throw domError("OperationError", "length must not be zero");
    }
    const length = alg.length ?? blockSizeBits(hash);
    bits = Math.ceil(length / 8) * 8;
    algorithm = hmacAlgorithm(hash, length);
  } else {
    checkUsages(usages, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
    const length = alg.length ?? 0;
    if (length !== 128 && length !== 192 && length !== 256) {
      throw domError("OperationError", "AES key length must be 128, 192 or 256");
    }
    bits = length;
    algorithm = aesAlgorithm(length);
  }
  if (usages.length === 0) {
    throw domError("SyntaxError", "Usages must not be empty for a secret key");
  }
  const handle = keyOf(generateSecret(bits, randomSeed(), extractable));
  return makeKey("secret", extractable, algorithm, usages, handle);
}

/**
 * Generate an asymmetric key pair.
 *
 * @param alg - The algorithm normalized for `generateKey`.
 * @param extractable - Whether the private key is extractable.
 * @param usages - The normalized usages.
 * @returns The key pair.
 */
function generateKeyPair(alg: Normalized, extractable: boolean, usages: KeyUsage[]): CryptoKeyPair {
  let algorithm: AlgorithmSlot;
  let publicUsages: KeyUsage[];
  let privateUsages: KeyUsage[];
  if (alg.name === "ECDSA") {
    checkUsages(usages, ["sign", "verify"]);
    const namedCurve = alg.namedCurve ?? "";
    if (!isSupportedCurve(namedCurve)) {
      throw domError("NotSupportedError", `Curve "${namedCurve}" is not supported`);
    }
    algorithm = ecAlgorithm(namedCurve);
    publicUsages = intersect(usages, ["verify"]);
    privateUsages = intersect(usages, ["sign"]);
  } else if (alg.name === "Ed25519") {
    checkUsages(usages, ["sign", "verify"]);
    algorithm = plainAlgorithm("Ed25519");
    publicUsages = intersect(usages, ["verify"]);
    privateUsages = intersect(usages, ["sign"]);
  } else {
    checkUsages(usages, ["deriveKey", "deriveBits"]);
    algorithm = plainAlgorithm("X25519");
    publicUsages = [];
    privateUsages = intersect(usages, ["deriveKey", "deriveBits"]);
  }
  if (privateUsages.length === 0) {
    throw domError("SyntaxError", "Usages must not be empty for a private key");
  }
  const curve = algorithm.namedCurve ?? algorithm.name;
  const privateHandle = keyOf(generatePrivate(curve, randomSeed(), extractable));
  const publicHandle = keyOf(componentPublicKey(privateHandle));

  // Each key exposes its own `algorithm` object, as the spec creates two.
  return {
    publicKey: makeKey("public", true, algorithm, publicUsages, publicHandle),
    privateKey: makeKey("private", extractable, algorithm, privateUsages, privateHandle),
  };
}

/**
 * The JWK export of a key.
 *
 * @param key - The key.
 * @returns The JWK.
 */
function exportJwk(key: CryptoKey): JsonWebKey {
  const state = stateOf(key);
  const material = jwkOf(componentExportJwk(state.handle));
  const name = state.algorithm.name;
  const jwk: JsonWebKey = {};
  if (name === "HMAC" || name === "AES-GCM") {
    jwk.kty = "oct";
    jwk.k = material.k;
    jwk.alg =
      name === "HMAC"
        ? hmacJwkAlg(state.algorithm.hash ?? "SHA-256")
        : aesJwkAlg(secretBits(state.handle));
  } else if (name === "ECDSA") {
    jwk.kty = "EC";
    jwk.crv = state.algorithm.namedCurve ?? "";
    jwk.x = material.x;
    jwk.y = material.y;
    if (material.d !== "") {
      jwk.d = material.d;
    }
  } else {
    jwk.kty = "OKP";
    jwk.crv = name;
    if (name === "Ed25519") {
      jwk.alg = "Ed25519";
    }
    jwk.x = material.x;
    if (material.d !== "") {
      jwk.d = material.d;
    }
  }
  finishJwk(jwk, key);
  return jwk;
}

/**
 * The checks the spec makes before every export.
 *
 * @param format - The format.
 * @param key - The key.
 * @throws `NotSupportedError`, `InvalidAccessError` or `TypeError` when the export isn't possible.
 */
function checkExport(format: KeyFormat, key: CryptoKey): void {
  if (!isCryptoKey(key)) {
    throw new TypeError("key is not a CryptoKey");
  }
  const state = stateOf(key);
  if (lookupName("exportKey", state.algorithm.name) === null) {
    throw domError("NotSupportedError", `${state.algorithm.name} keys cannot be exported`);
  }
  if (!state.extractable) {
    throw domError("InvalidAccessError", "Key is not extractable");
  }
  rejectDerFormats(format);
  if (format !== "raw" && format !== "jwk") {
    throw new TypeError(`"${String(format)}" is not a key format`);
  }
}

/**
 * The raw export of a key.
 *
 * @param key - The key.
 * @returns The bytes.
 */
function exportRaw(key: CryptoKey): Uint8Array {
  if (key.type === "private") {
    throw domError("InvalidAccessError", "Private keys cannot be exported as raw");
  }
  return bytesOf(componentExportRaw(stateOf(key).handle));
}

/**
 * The spec's "get key length" for a derived key type.
 *
 * @param alg - The algorithm normalized for `getKeyLength`.
 * @returns The length in bits, or `null` for HKDF and PBKDF2.
 */
function keyLength(alg: Normalized): number | null {
  if (alg.name === "HMAC") {
    if (alg.length === 0) {
      throw new TypeError("length must not be zero");
    }
    return alg.length ?? blockSizeBits(alg.hash ?? "SHA-256");
  }
  if (alg.name === "AES-GCM") {
    const length = alg.length ?? 0;
    if (length !== 128 && length !== 192 && length !== 256) {
      throw domError("OperationError", "AES key length must be 128, 192 or 256");
    }
    return length;
  }
  return null;
}

/**
 * Check that `key` is for `name` and allows `usage`.
 *
 * @param key - The key.
 * @param name - The normalized algorithm name.
 * @param usage - The usage needed.
 * @throws `InvalidAccessError` otherwise.
 */
function checkKey(key: CryptoKey, name: string, usage: KeyUsage): void {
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

/**
 * The spec's derive bits operation.
 *
 * @param alg - The algorithm normalized for `deriveBits`.
 * @param key - The base key, already checked.
 * @param length - The length in bits, or `null`.
 * @returns The bits.
 */
function deriveBitsWith(alg: Normalized, key: CryptoKey, length: number | null): Uint8Array {
  const handle = stateOf(key).handle;
  if (alg.name === "HKDF") {
    if (length === null || length % 8 !== 0) {
      throw domError("OperationError", "length must be a multiple of 8");
    }
    const hash = alg.hash ?? "SHA-256";
    if (length > 255 * hashBits(hash)) {
      throw domError("OperationError", "length is too long for HKDF");
    }
    return bytesOf(
      hkdfDerive(
        handle,
        hash,
        alg.salt ?? new Uint8Array(0),
        alg.info ?? new Uint8Array(0),
        length,
      ),
    );
  }
  if (alg.name === "PBKDF2") {
    if (length === null || length % 8 !== 0) {
      throw domError("OperationError", "length must be a multiple of 8");
    }
    if (alg.iterations === 0) {
      throw domError("OperationError", "iterations must not be zero");
    }
    const hash = alg.hash ?? "SHA-256";
    return bytesOf(
      pbkdf2Derive(handle, hash, alg.salt ?? new Uint8Array(0), alg.iterations ?? 1, length),
    );
  }

  // X25519
  const publicKey = alg.publicKey;
  if (publicKey === null) {
    throw missing("public");
  }
  if (publicKey.type !== "public") {
    throw domError("InvalidAccessError", "public must be a public key");
  }
  if (stateOf(publicKey).algorithm.name !== stateOf(key).algorithm.name) {
    throw domError("InvalidAccessError", "public is not an X25519 key");
  }
  return bytesOf(x25519Derive(handle, stateOf(publicKey).handle, length !== null, length ?? 0));
}

/**
 * Serialize a JWK to UTF-8 JSON, for `wrapKey`.
 *
 * @param jwk - The key.
 * @returns The bytes.
 */
function serializeJwk(jwk: JsonWebKey): Uint8Array {
  return utf8Encode(JSON.stringify(jwk));
}

/**
 * Parse UTF-8 JSON into a JWK, for `unwrapKey`.
 *
 * @param bytes - The bytes.
 * @returns The key.
 * @throws `DataError` if the bytes are not a JSON object.
 */
function parseJwk(bytes: Uint8Array): JsonWebKey {
  let jwk: JsonWebKey;
  try {
    // "UTF-8 decode without BOM": a leading byte order mark stays, and JSON.parse rejects it.
    jwk = JSON.parse(new Utf8Decoder().decode(bytes, true, false)) as JsonWebKey;
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    throw domError("DataError", `Unwrapped key is not valid JSON: ${error.message}`);
  }
  if (jwk === null || typeof jwk !== "object" || Array.isArray(jwk)) {
    throw domError("DataError", "Unwrapped key is not a JSON object");
  }
  return jwk;
}

/**
 * Check a key format value from untyped code.
 *
 * @param format - The format.
 * @throws `TypeError` if it isn't a `KeyFormat`.
 */
function checkFormat(format: KeyFormat): void {
  if (format !== "raw" && format !== "spki" && format !== "pkcs8" && format !== "jwk") {
    throw new TypeError(`"${String(format)}" is not a key format`);
  }
}

/**
 * Turn `importKey`'s key data into a `KeyInput`, as the spec's WebIDL conversion does.
 *
 * @param format - The format.
 * @param keyData - The key data.
 * @returns The input.
 * @throws `TypeError` if the data doesn't fit the format.
 */
function keyInput(format: KeyFormat, keyData: BufferSource | JsonWebKey): KeyInput {
  if (format === "jwk") {
    if (
      keyData === null ||
      typeof keyData !== "object" ||
      keyData instanceof ArrayBuffer ||
      ArrayBuffer.isView(keyData)
    ) {
      throw new TypeError("keyData must be a JsonWebKey for the jwk format");
    }
    return new KeyInput(null, keyData);
  }
  if (keyData instanceof ArrayBuffer) {
    return new KeyInput(new Uint8Array(keyData.slice(0)), null);
  }
  if (ArrayBuffer.isView(keyData)) {
    return new KeyInput(copyBytes(keyData, "keyData"), null);
  }
  throw new TypeError(`keyData must be a BufferSource for the ${format} format`);
}

/**
 * The Web Cryptography API's `SubtleCrypto`.
 *
 * Every method returns a promise, which rejects with the errors the spec lists.
 */
export class SubtleCrypto {
  /** `"SubtleCrypto"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "SubtleCrypto";
  }

  /** Not for user code: the only instance is `crypto.subtle`. */
  constructor() {
    if (!constructingSubtle) {
      throw new TypeError("Illegal constructor");
    }
  }

  /**
   * Hash `data`.
   *
   * @param algorithm - `"SHA-1"`, `"SHA-256"`, `"SHA-384"` or `"SHA-512"`.
   * @param data - The bytes to hash.
   * @returns The digest.
   */
  async digest(algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> {
    checkArgumentCount(arguments.length, 2, "Failed to execute 'digest' on 'SubtleCrypto'");
    const alg = normalize("digest", algorithm);
    const bytes = copyBytes(data, "data");
    return toArrayBuffer(bytesOf(componentDigest(alg.name, bytes)));
  }

  /**
   * Encrypt `data` (AES-GCM).
   *
   * @param algorithm - The `AesGcmParams`.
   * @param key - A key with the `encrypt` usage.
   * @param data - The plaintext.
   * @returns The ciphertext followed by the tag.
   */
  async encrypt(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> {
    checkArgumentCount(arguments.length, 3, "Failed to execute 'encrypt' on 'SubtleCrypto'");
    const alg = normalize("encrypt", algorithm);
    const bytes = copyBytes(data, "data");
    checkKey(key, alg.name, "encrypt");
    return toArrayBuffer(aesGcm(alg, key, bytes, true));
  }

  /**
   * Decrypt `data` (AES-GCM).
   *
   * @param algorithm - The `AesGcmParams`.
   * @param key - A key with the `decrypt` usage.
   * @param data - The ciphertext followed by the tag.
   * @returns The plaintext.
   */
  async decrypt(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> {
    checkArgumentCount(arguments.length, 3, "Failed to execute 'decrypt' on 'SubtleCrypto'");
    const alg = normalize("decrypt", algorithm);
    const bytes = copyBytes(data, "data");
    checkKey(key, alg.name, "decrypt");
    return toArrayBuffer(aesGcm(alg, key, bytes, false));
  }

  /**
   * Sign `data` (HMAC, ECDSA or Ed25519).
   *
   * @param algorithm - The algorithm (`EcdsaParams` for ECDSA).
   * @param key - A key with the `sign` usage.
   * @param data - The bytes to sign.
   * @returns The signature (`r || s` for ECDSA).
   */
  async sign(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> {
    checkArgumentCount(arguments.length, 3, "Failed to execute 'sign' on 'SubtleCrypto'");
    const alg = normalize("sign", algorithm);
    const bytes = copyBytes(data, "data");
    checkKey(key, alg.name, "sign");
    const handle = stateOf(key).handle;
    if (alg.name === "HMAC") {
      return toArrayBuffer(bytesOf(hmacSign(handle, hmacHash(key), bytes)));
    }
    if (key.type !== "private") {
      throw domError("InvalidAccessError", "Signing needs a private key");
    }
    if (alg.name === "ECDSA") {
      return toArrayBuffer(bytesOf(ecdsaSign(handle, alg.hash ?? "SHA-256", bytes)));
    }
    return toArrayBuffer(bytesOf(ed25519Sign(handle, bytes)));
  }

  /**
   * Verify a signature (HMAC, ECDSA or Ed25519).
   *
   * @param algorithm - The algorithm (`EcdsaParams` for ECDSA).
   * @param key - A key with the `verify` usage.
   * @param signature - The signature.
   * @param data - The signed bytes.
   * @returns Whether the signature is valid.
   */
  async verify(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    signature: BufferSource,
    data: BufferSource,
  ): Promise<boolean> {
    checkArgumentCount(arguments.length, 4, "Failed to execute 'verify' on 'SubtleCrypto'");
    const alg = normalize("verify", algorithm);
    const signatureBytes = copyBytes(signature, "signature");
    const bytes = copyBytes(data, "data");
    checkKey(key, alg.name, "verify");
    const handle = stateOf(key).handle;
    if (alg.name === "HMAC") {
      return validOf(hmacVerify(handle, hmacHash(key), bytes, signatureBytes));
    }
    if (key.type !== "public") {
      throw domError("InvalidAccessError", "Verification needs a public key");
    }
    if (alg.name === "ECDSA") {
      return validOf(ecdsaVerify(handle, alg.hash ?? "SHA-256", bytes, signatureBytes));
    }
    return validOf(ed25519Verify(handle, bytes, signatureBytes));
  }

  /**
   * Generate an asymmetric key pair (ECDSA, Ed25519, X25519).
   *
   * @param algorithm - The algorithm (`EcKeyGenParams` for ECDSA).
   * @param extractable - Whether the private key is extractable.
   * @param keyUsages - The usages, split between the two keys.
   * @returns The key pair.
   */
  generateKey(
    algorithm: "Ed25519" | "X25519" | { name: "Ed25519" } | { name: "X25519" } | EcKeyGenParams,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKeyPair>;
  /**
   * Generate a symmetric key (HMAC, AES-GCM).
   *
   * @param algorithm - The algorithm (`HmacKeyGenParams` or `AesKeyGenParams`).
   * @param extractable - Whether the key is extractable.
   * @param keyUsages - The usages.
   * @returns The key.
   */
  generateKey(
    algorithm: AesKeyGenParams | HmacKeyGenParams,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey>;
  /**
   * Generate a key or key pair.
   *
   * @param algorithm - The algorithm.
   * @param extractable - Whether the (private) key is extractable.
   * @param keyUsages - The usages.
   * @returns A `CryptoKey` for symmetric algorithms, a `CryptoKeyPair` for asymmetric ones.
   */
  generateKey(
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey | CryptoKeyPair>;
  async generateKey(
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey | CryptoKeyPair> {
    checkArgumentCount(arguments.length, 3, "Failed to execute 'generateKey' on 'SubtleCrypto'");
    const alg = normalize("generateKey", algorithm);
    const usages = normalizeUsages(keyUsages);
    if (alg.name === "HMAC" || alg.name === "AES-GCM") {
      return generateSecretKey(alg, Boolean(extractable), usages);
    }
    return generateKeyPair(alg, Boolean(extractable), usages);
  }

  /**
   * Derive a key from a base key (HKDF, PBKDF2, X25519).
   *
   * @param algorithm - The derivation algorithm (`HkdfParams`, `Pbkdf2Params`, `EcdhKeyDeriveParams`).
   * @param baseKey - A key with the `deriveKey` usage.
   * @param derivedKeyType - The algorithm of the derived key (HMAC or AES-GCM with its length).
   * @param extractable - Whether the derived key is extractable.
   * @param keyUsages - The derived key's usages.
   * @returns The derived key.
   */
  async deriveKey(
    algorithm: AlgorithmIdentifier,
    baseKey: CryptoKey,
    derivedKeyType: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey> {
    checkArgumentCount(arguments.length, 5, "Failed to execute 'deriveKey' on 'SubtleCrypto'");
    const alg = normalize("deriveBits", algorithm);
    const importAlg = normalize("importKey", derivedKeyType);
    const lengthAlg = normalize("getKeyLength", derivedKeyType);
    const usages = normalizeUsages(keyUsages);
    checkKey(baseKey, alg.name, "deriveKey");
    const length = keyLength(lengthAlg);
    const secret = deriveBitsWith(alg, baseKey, length);
    return importAny("raw", new KeyInput(secret, null), importAlg, Boolean(extractable), usages);
  }

  /**
   * Derive bits from a base key (HKDF, PBKDF2, X25519).
   *
   * @param algorithm - The derivation algorithm.
   * @param baseKey - A key with the `deriveBits` usage.
   * @param length - The number of bits; `null` (X25519 only) for the whole secret.
   * @returns The bits.
   */
  async deriveBits(
    algorithm: AlgorithmIdentifier,
    baseKey: CryptoKey,
    length: number | null = null,
  ): Promise<ArrayBuffer> {
    checkArgumentCount(arguments.length, 2, "Failed to execute 'deriveBits' on 'SubtleCrypto'");
    const alg = normalize("deriveBits", algorithm);
    const bits =
      length === null || length === undefined
        ? null
        : enforceRange(length, UNSIGNED_LONG_MAX, "length");
    checkKey(baseKey, alg.name, "deriveBits");
    return toArrayBuffer(deriveBitsWith(alg, baseKey, bits));
  }

  /**
   * Import a JSON Web Key.
   *
   * @param format - `"jwk"`.
   * @param keyData - The key.
   * @param algorithm - The key's algorithm.
   * @param extractable - Whether the key is extractable.
   * @param keyUsages - The usages.
   * @returns The key.
   */
  importKey(
    format: "jwk",
    keyData: JsonWebKey,
    algorithm: AlgorithmIdentifier | HmacImportParams | EcKeyImportParams,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey>;
  /**
   * Import a key from bytes.
   *
   * @param format - `"raw"` (`"spki"` and `"pkcs8"` reject with `NotSupportedError`).
   * @param keyData - The bytes.
   * @param algorithm - The key's algorithm.
   * @param extractable - Whether the key is extractable.
   * @param keyUsages - The usages.
   * @returns The key.
   */
  importKey(
    format: "raw" | "spki" | "pkcs8",
    keyData: BufferSource,
    algorithm: AlgorithmIdentifier | HmacImportParams | EcKeyImportParams,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey>;
  /**
   * Import a key.
   *
   * @param format - The format.
   * @param keyData - A `JsonWebKey` for `jwk`, bytes otherwise.
   * @param algorithm - The key's algorithm.
   * @param extractable - Whether the key is extractable.
   * @param keyUsages - The usages.
   * @returns The key.
   */
  importKey(
    format: KeyFormat,
    keyData: BufferSource | JsonWebKey,
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey>;
  async importKey(
    format: KeyFormat,
    keyData: BufferSource | JsonWebKey,
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey> {
    checkArgumentCount(arguments.length, 5, "Failed to execute 'importKey' on 'SubtleCrypto'");
    checkFormat(format);
    const usages = normalizeUsages(keyUsages);
    const alg = normalize("importKey", algorithm);
    const input = keyInput(format, keyData);
    return importAny(format, input, alg, Boolean(extractable), usages);
  }

  /**
   * Export a key as a JSON Web Key.
   *
   * @param format - `"jwk"`.
   * @param key - An extractable key.
   * @returns The JWK.
   */
  exportKey(format: "jwk", key: CryptoKey): Promise<JsonWebKey>;
  /**
   * Export a key as bytes.
   *
   * @param format - `"raw"` (`"spki"` and `"pkcs8"` reject with `NotSupportedError`).
   * @param key - An extractable key.
   * @returns The bytes.
   */
  exportKey(format: "raw" | "spki" | "pkcs8", key: CryptoKey): Promise<ArrayBuffer>;
  /**
   * Export a key.
   *
   * @param format - The format.
   * @param key - An extractable key.
   * @returns A `JsonWebKey` for `jwk`, an `ArrayBuffer` otherwise.
   */
  exportKey(format: KeyFormat, key: CryptoKey): Promise<JsonWebKey | ArrayBuffer>;
  async exportKey(format: KeyFormat, key: CryptoKey): Promise<JsonWebKey | ArrayBuffer> {
    checkArgumentCount(arguments.length, 2, "Failed to execute 'exportKey' on 'SubtleCrypto'");
    checkFormat(format);
    checkExport(format, key);
    if (format === "jwk") {
      return exportJwk(key);
    }
    return toArrayBuffer(exportRaw(key));
  }

  /**
   * Export a key and encrypt it (AES-GCM).
   *
   * @param format - The export format.
   * @param key - The extractable key to wrap.
   * @param wrappingKey - A key with the `wrapKey` usage.
   * @param wrapAlgorithm - The encryption algorithm (`AesGcmParams`).
   * @returns The wrapped key.
   */
  async wrapKey(
    format: KeyFormat,
    key: CryptoKey,
    wrappingKey: CryptoKey,
    wrapAlgorithm: AlgorithmIdentifier,
  ): Promise<ArrayBuffer> {
    checkArgumentCount(arguments.length, 4, "Failed to execute 'wrapKey' on 'SubtleCrypto'");
    checkFormat(format);
    const alg = normalize("encrypt", wrapAlgorithm);
    checkKey(wrappingKey, alg.name, "wrapKey");
    checkExport(format, key);
    const bytes = format === "jwk" ? serializeJwk(exportJwk(key)) : exportRaw(key);
    return toArrayBuffer(aesGcm(alg, wrappingKey, bytes, true));
  }

  /**
   * Decrypt a wrapped key and import it (AES-GCM).
   *
   * @param format - The format of the wrapped key.
   * @param wrappedKey - The wrapped key.
   * @param unwrappingKey - A key with the `unwrapKey` usage.
   * @param unwrapAlgorithm - The decryption algorithm (`AesGcmParams`).
   * @param unwrappedKeyAlgorithm - The algorithm of the unwrapped key.
   * @param extractable - Whether the unwrapped key is extractable.
   * @param keyUsages - The unwrapped key's usages.
   * @returns The unwrapped key.
   */
  async unwrapKey(
    format: KeyFormat,
    wrappedKey: BufferSource,
    unwrappingKey: CryptoKey,
    unwrapAlgorithm: AlgorithmIdentifier,
    unwrappedKeyAlgorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: Iterable<KeyUsage>,
  ): Promise<CryptoKey> {
    checkArgumentCount(arguments.length, 7, "Failed to execute 'unwrapKey' on 'SubtleCrypto'");
    checkFormat(format);
    const alg = normalize("decrypt", unwrapAlgorithm);
    const importAlg = normalize("importKey", unwrappedKeyAlgorithm);
    const usages = normalizeUsages(keyUsages);
    const bytes = copyBytes(wrappedKey, "wrappedKey");
    checkKey(unwrappingKey, alg.name, "unwrapKey");
    const plain = aesGcm(alg, unwrappingKey, bytes, false);
    const input =
      format === "jwk" ? new KeyInput(null, parseJwk(plain)) : new KeyInput(plain, null);
    return importAny(format, input, importAlg, Boolean(extractable), usages);
  }
}

/**
 * The hash of an HMAC key.
 *
 * @param key - The key.
 * @returns The registered hash name.
 */
function hmacHash(key: CryptoKey): string {
  return stateOf(key).algorithm.hash ?? "SHA-256";
}

/**
 * AES-GCM encryption or decryption with the spec's parameter checks.
 *
 * @param alg - The normalized `AesGcmParams`.
 * @param key - The key, already checked.
 * @param data - The input.
 * @param encrypt - Encrypt, or decrypt.
 * @returns The output.
 */
function aesGcm(alg: Normalized, key: CryptoKey, data: Uint8Array, encrypt: boolean): Uint8Array {
  const tagLength = alg.tagLength ?? 128;
  if ([32, 64, 96, 104, 112, 120, 128].indexOf(tagLength) < 0) {
    throw domError("OperationError", "Invalid tagLength");
  }
  const iv = alg.iv ?? new Uint8Array(0);
  const additionalData = alg.additionalData ?? new Uint8Array(0);
  const handle = stateOf(key).handle;
  if (encrypt) {
    return bytesOf(aesGcmEncrypt(handle, iv, additionalData, tagLength, data));
  }
  if (data.byteLength < tagLength / 8) {
    throw domError("OperationError", "Ciphertext is shorter than the tag");
  }
  return bytesOf(aesGcmDecrypt(handle, iv, additionalData, tagLength, data));
}

/**
 * Free a key's material in the component and stop tracking it for garbage collection. Does
 * nothing if it was already freed.
 *
 * @param state - The key's state.
 */
function disposeKeyState(state: CryptoKeyState): void {
  if (state.handle === 0) {
    return;
  }
  keyRegistry?.unregister(state);
  freeKey(state.handle);
  state.handle = 0;
}

/**
 * Free the component-side material of a key now, rather than when the key is garbage collected.
 *
 * Non-standard: the Web Cryptography API has no way to release a key. It exists because key
 * material lives in the composed crypto component, outside the JavaScript heap, and is otherwise
 * freed only when the key is garbage collected (through `FinalizationRegistry`, on engines that
 * have it), which may be late or never; a component that creates many short-lived keys can free
 * them deterministically. The key must not be used afterwards; operations on it reject with
 * `InvalidAccessError`. Repeated calls are harmless.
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

/** Whether this module is creating the `SubtleCrypto` instance. */
let constructingSubtle = false;

/**
 * Create the `SubtleCrypto` instance behind `crypto.subtle`. For `crypto.ts` only.
 *
 * @returns A new instance.
 */
export function createSubtleCrypto(): SubtleCrypto {
  constructingSubtle = true;
  try {
    return new SubtleCrypto();
  } finally {
    constructingSubtle = false;
  }
}
