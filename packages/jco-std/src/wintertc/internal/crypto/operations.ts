/**
 * Deriving bits and keys, and AES-GCM.
 */
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  hkdfDerive,
  hkdfDeriveKey,
  pbkdf2Derive,
  pbkdf2DeriveKey,
  x25519Derive,
  x25519DeriveKey,
} from "jco:wintertc/crypto@0.1.0";
import type { Key as HostKey } from "jco:wintertc/crypto@0.1.0";

import { blockSizeBits, hashBits, isAesLength, need } from "./algorithm.js";
import type { Normalized } from "./algorithm.js";
import { domError, host } from "./errors.js";
import { hostKeyOf, stateOf } from "./key.js";
import type { CryptoKey } from "./key.js";

/**
 * The spec's "get key length" for a derived key type.
 *
 * @param alg - The algorithm normalized for `getKeyLength`.
 * @returns The length in bits, or `null` for HKDF and PBKDF2.
 */
export function keyLength(alg: Normalized): number | null {
  if (alg.name === "HMAC") {
    if (alg.length === 0) {
      throw new TypeError("length must not be zero");
    }
    return alg.length ?? blockSizeBits(need(alg.hash, "hash"));
  }
  if (alg.name === "AES-GCM") {
    if (!isAesLength(alg.length)) {
      throw domError("OperationError", "AES key length must be 128, 192 or 256");
    }
    return alg.length;
  }
  return null;
}

/** The host's derivation functions, for one kind of output. */
interface Derivation<Output> {
  hkdf(key: HostKey, hash: string, salt: Uint8Array, info: Uint8Array, length: number): Output;
  pbkdf2(key: HostKey, hash: string, salt: Uint8Array, iterations: number, length: number): Output;
  x25519(privateKey: HostKey, publicKey: HostKey, truncate: boolean, length: number): Output;
}

/** Derivation whose output is returned as bytes. */
const INTO_BITS: Derivation<Uint8Array> = {
  hkdf: hkdfDerive,
  pbkdf2: pbkdf2Derive,
  x25519: x25519Derive,
};

/**
 * Derivation whose output becomes a secret key in the host.
 *
 * @param extractable - Whether that key is extractable.
 * @returns The functions.
 */
function intoKey(extractable: boolean): Derivation<HostKey> {
  return {
    hkdf: (key, hash, salt, info, length) =>
      hkdfDeriveKey(key, hash, salt, info, length, extractable),
    pbkdf2: (key, hash, salt, iterations, length) =>
      pbkdf2DeriveKey(key, hash, salt, iterations, length, extractable),
    x25519: (privateKey, publicKey, truncate, length) =>
      x25519DeriveKey(privateKey, publicKey, truncate, length, extractable),
  };
}

/**
 * The spec's derive bits operation, with the output the derivation functions give.
 *
 * @param alg - The algorithm normalized for `deriveBits`.
 * @param key - The base key, already checked.
 * @param length - The length in bits, or `null`.
 * @param into - The host's derivation functions.
 * @returns The output.
 */
function derive<Output>(
  alg: Normalized,
  key: CryptoKey,
  length: number | null,
  into: Derivation<Output>,
): Output {
  const hostKey = hostKeyOf(key);
  if (alg.name === "HKDF") {
    if (length === null || length % 8 !== 0) {
      throw domError("OperationError", "length must be a multiple of 8");
    }
    const bits = length;
    const hash = need(alg.hash, "hash");
    if (bits > 255 * hashBits(hash)) {
      throw domError("OperationError", "length is too long for HKDF");
    }
    const salt = need(alg.salt, "salt");
    const info = need(alg.info, "info");
    return host(() => into.hkdf(hostKey, hash, salt, info, bits));
  }
  if (alg.name === "PBKDF2") {
    if (length === null || length % 8 !== 0) {
      throw domError("OperationError", "length must be a multiple of 8");
    }
    const bits = length;
    const iterations = need(alg.iterations, "iterations");
    if (iterations === 0) {
      throw domError("OperationError", "iterations must not be zero");
    }
    const hash = need(alg.hash, "hash");
    const salt = need(alg.salt, "salt");
    return host(() => into.pbkdf2(hostKey, hash, salt, iterations, bits));
  }

  // X25519
  const publicKey = need(alg.publicKey, "public");
  if (stateOf(publicKey).type !== "public") {
    throw domError("InvalidAccessError", "public must be a public key");
  }
  if (stateOf(publicKey).algorithm.name !== stateOf(key).algorithm.name) {
    throw domError("InvalidAccessError", "public is not an X25519 key");
  }
  const theirs = hostKeyOf(publicKey);
  return host(() => into.x25519(hostKey, theirs, length !== null, length ?? 0));
}

/**
 * Derive bits from a base key.
 *
 * @param alg - The algorithm normalized for `deriveBits`.
 * @param key - The base key, already checked.
 * @param length - The length in bits, or `null`.
 * @returns The bits.
 */
export function deriveBitsWith(alg: Normalized, key: CryptoKey, length: number | null): Uint8Array {
  return derive(alg, key, length, INTO_BITS);
}

/**
 * Derive a secret key from a base key. The derived bits stay in the host.
 *
 * @param alg - The algorithm normalized for `deriveBits`.
 * @param key - The base key, already checked.
 * @param length - The derived key's length in bits, or `null`.
 * @param extractable - Whether the derived key is extractable.
 * @returns The host's key.
 */
export function deriveSecretWith(
  alg: Normalized,
  key: CryptoKey,
  length: number | null,
  extractable: boolean,
): HostKey {
  return derive(alg, key, length, intoKey(extractable));
}

/**
 * The hash of an HMAC key.
 *
 * @param key - The key.
 * @returns The registered hash name.
 */
export function hmacHash(key: CryptoKey): string {
  return need(stateOf(key).algorithm.hash, "hash");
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
export function aesGcm(
  alg: Normalized,
  key: CryptoKey,
  data: Uint8Array,
  encrypt: boolean,
): Uint8Array {
  const tagLength = alg.tagLength ?? 128;
  if ([32, 64, 96, 104, 112, 120, 128].indexOf(tagLength) < 0) {
    throw domError("OperationError", "Invalid tagLength");
  }
  const iv = need(alg.iv, "iv");
  const additionalData = alg.additionalData ?? new Uint8Array(0);
  const hostKey = hostKeyOf(key);
  if (encrypt) {
    return host(() => aesGcmEncrypt(hostKey, iv, additionalData, tagLength, data));
  }
  if (data.byteLength < tagLength / 8) {
    throw domError("OperationError", "Ciphertext is shorter than the tag");
  }
  return host(() => aesGcmDecrypt(hostKey, iv, additionalData, tagLength, data));
}
