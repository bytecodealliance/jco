/**
 * The spec's algorithm normalization, and facts about the supported algorithms.
 */
import { asciiLowercase } from "../ascii.js";
import { copyBytes } from "../buffers.js";
import { toDOMString, toDouble } from "../webidl.js";
import { domError } from "./errors.js";
import { isCryptoKey } from "./key.js";
import type { CryptoKey } from "./key.js";
import type { Algorithm, AlgorithmIdentifier } from "./types.js";

/**
 * The members of the algorithm dictionaries this implementation reads, as untyped code may pass
 * them. Every `Algorithm` is assignable to it.
 */
export interface AlgorithmMembers extends Algorithm {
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

/**
 * WebIDL `[EnforceRange]` conversion to an unsigned integer type.
 *
 * @param value - The value.
 * @param max - The type's largest value.
 * @param what - The member name, for the error message.
 * @returns The integer.
 * @throws `TypeError` for a symbol or a bigint, or if the value is not finite or out of range.
 */
export function enforceRange(value: unknown, max: number, what: string): number {
  const integer = Math.trunc(toDouble(value, what));
  if (integer < 0 || integer > max) {
    throw new TypeError(`${what} is out of range`);
  }
  return integer;
}

/** The largest `unsigned long`. */
export const UNSIGNED_LONG_MAX = 4294967295;

/** An operation that algorithms register for. */
export type Operation =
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
export function registered(op: Operation): string[] {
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
export function lookupName(op: Operation, name: string): string | null {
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

/** A normalized algorithm: the registered name and the converted dictionary members. */
export class Normalized {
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
export function missing(member: string): TypeError {
  return new TypeError(`Missing required member "${member}" in algorithm`);
}

/**
 * A member that normalization converted for this algorithm and operation.
 *
 * @param value - The member of the `Normalized`, or a key's algorithm.
 * @param member - The member name.
 * @returns The value.
 * @throws `TypeError` if it is absent.
 */
export function need<Value>(value: Value | null | undefined, member: string): Value {
  if (value === null || value === undefined) {
    throw missing(member);
  }
  return value;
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
export function algorithmName(algorithm: unknown): string {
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
export function normalizeHash(hash: unknown): string {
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
export function normalize(op: Operation, algorithm: AlgorithmIdentifier): Normalized {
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
    result.namedCurve = toDOMString(params.namedCurve);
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

/**
 * The block size of a hash in bits, the default HMAC key length.
 *
 * @param name - The registered hash name.
 * @returns The block size in bits.
 */
export function blockSizeBits(name: string): number {
  return name === "SHA-384" || name === "SHA-512" ? 1024 : 512;
}

/**
 * The output size of a hash in bits.
 *
 * @param name - The registered hash name.
 * @returns The digest size in bits.
 */
export function hashBits(name: string): number {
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
 * Whether a length in bits is one an AES key can have.
 *
 * @param bits - The length.
 * @returns True for 128, 192 and 256.
 */
export function isAesLength(bits: number | null): bits is number {
  return bits === 128 || bits === 192 || bits === 256;
}

/**
 * Whether the host supports a NIST curve.
 *
 * @param namedCurve - The curve name.
 * @returns True for `"P-256"` and `"P-384"`.
 */
export function isSupportedCurve(namedCurve: string): boolean {
  return namedCurve === "P-256" || namedCurve === "P-384";
}
