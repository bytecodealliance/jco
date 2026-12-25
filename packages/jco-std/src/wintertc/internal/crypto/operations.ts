/**
 * Deriving bits, and AES-GCM.
 */
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  hkdfDerive,
  pbkdf2Derive,
  x25519Derive,
} from "jco:wintertc/crypto@0.1.0";

import { blockSizeBits, hashBits, missing } from "./algorithm.js";
import type { Normalized } from "./algorithm.js";
import { bytesOf, domError } from "./errors.js";
import { stateOf } from "./key.js";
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
 * The spec's derive bits operation.
 *
 * @param alg - The algorithm normalized for `deriveBits`.
 * @param key - The base key, already checked.
 * @param length - The length in bits, or `null`.
 * @returns The bits.
 */
export function deriveBitsWith(alg: Normalized, key: CryptoKey, length: number | null): Uint8Array {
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
  if (stateOf(publicKey).type !== "public") {
    throw domError("InvalidAccessError", "public must be a public key");
  }
  if (stateOf(publicKey).algorithm.name !== stateOf(key).algorithm.name) {
    throw domError("InvalidAccessError", "public is not an X25519 key");
  }
  return bytesOf(x25519Derive(handle, stateOf(publicKey).handle, length !== null, length ?? 0));
}

/**
 * The hash of an HMAC key.
 *
 * @param key - The key.
 * @returns The registered hash name.
 */
export function hmacHash(key: CryptoKey): string {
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
