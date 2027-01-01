/**
 * `SubtleCrypto` and `CryptoKey` (Web Cryptography API, Level 2).
 *
 * No cryptography runs in the component: every operation is a call to the host through
 * `jco:wintertc/crypto@0.1.0`, which a component using this module imports and the host must
 * provide (jco's Node.js host does, on `node:crypto`). Each `CryptoKey` holds a key resource of
 * the host, which generates keys itself, keeps their material, and refuses to export
 * non-extractable ones. Key material is in this module (but not given to its callers) only in
 * `importKey`, where the caller supplies it, and in `unwrapKey`, between decrypting and importing.
 *
 * The host discards a key's material when the `CryptoKey` is garbage collected.
 * `disposeCryptoKey(key)` has it discarded right away, for code that wants to release key material
 * deterministically.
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
 * - The host may limit the length of an AES-GCM `iv`; a length it doesn't take rejects with
 *   `OperationError`.
 * - A `JsonWebKey` is read as given rather than converted to a fresh dictionary first.
 * - `importKey`, `exportKey` and `generateKey` have overloads that narrow the key data and result
 *   by format or algorithm, as TypeScript's DOM library declares them, in addition to the spec's
 *   signatures with unions.
 *
 * Non-standard additions:
 * - `disposeCryptoKey()`; see its documentation for why it exists.
 */
import {
  digest as hostDigest,
  ecdsaSign,
  ecdsaVerify,
  ed25519Sign,
  ed25519Verify,
  hmacSign,
  hmacVerify,
} from "jco:wintertc/crypto@0.1.0";

import { copyBytes } from "./internal/buffers.js";
import { checkArgumentCount } from "./internal/webidl.js";
import { enforceRange, need, normalize, UNSIGNED_LONG_MAX } from "./internal/crypto/algorithm.js";
import { domError, host } from "./internal/crypto/errors.js";
import { checkExport, exportRaw } from "./internal/crypto/export.js";
import { generateKeyPair, generateSecretKey } from "./internal/crypto/generate.js";
import { checkFormat, importAny, importDerived, keyInput } from "./internal/crypto/import.js";
import type { KeyInput } from "./internal/crypto/import.js";
import { exportJwk, parseJwk, serializeJwk } from "./internal/crypto/jwk.js";
import { checkKey, CryptoKey, hostKeyOf, stateOf } from "./internal/crypto/key.js";
import {
  aesGcm,
  deriveBitsWith,
  deriveSecretWith,
  hmacHash,
  keyLength,
} from "./internal/crypto/operations.js";
import type {
  AesKeyGenParams,
  AlgorithmIdentifier,
  BufferSource,
  CryptoKeyPair,
  EcKeyGenParams,
  EcKeyImportParams,
  HmacImportParams,
  HmacKeyGenParams,
  JsonWebKey,
  KeyFormat,
  KeyUsage,
} from "./internal/crypto/types.js";
import { normalizeUsages } from "./internal/crypto/usages.js";

export { CryptoKey, disposeCryptoKey } from "./internal/crypto/key.js";
export type {
  AesDerivedKeyParams,
  AesGcmParams,
  AesKeyAlgorithm,
  AesKeyGenParams,
  Algorithm,
  AlgorithmIdentifier,
  BufferSource,
  CryptoKeyPair,
  EcKeyAlgorithm,
  EcKeyGenParams,
  EcKeyImportParams,
  EcdhKeyDeriveParams,
  EcdsaParams,
  HashAlgorithmIdentifier,
  HkdfParams,
  HmacImportParams,
  HmacKeyAlgorithm,
  HmacKeyGenParams,
  JsonWebKey,
  KeyAlgorithm,
  KeyFormat,
  KeyType,
  KeyUsage,
  Pbkdf2Params,
  RsaOtherPrimesInfo,
} from "./internal/crypto/types.js";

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

/** Whether this module is creating the `SubtleCrypto` instance. */
let constructingSubtle = false;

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
    return toArrayBuffer(host(() => hostDigest(alg.name, bytes)));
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
    const hostKey = hostKeyOf(key);
    if (alg.name === "HMAC") {
      const hash = hmacHash(key);
      return toArrayBuffer(host(() => hmacSign(hostKey, hash, bytes)));
    }
    if (stateOf(key).type !== "private") {
      throw domError("InvalidAccessError", "Signing needs a private key");
    }
    if (alg.name === "ECDSA") {
      const hash = need(alg.hash, "hash");
      return toArrayBuffer(host(() => ecdsaSign(hostKey, hash, bytes)));
    }
    return toArrayBuffer(host(() => ed25519Sign(hostKey, bytes)));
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
    const hostKey = hostKeyOf(key);
    if (alg.name === "HMAC") {
      const hash = hmacHash(key);
      return host(() => hmacVerify(hostKey, hash, bytes, signatureBytes));
    }
    if (stateOf(key).type !== "public") {
      throw domError("InvalidAccessError", "Verification needs a public key");
    }
    if (alg.name === "ECDSA") {
      const hash = need(alg.hash, "hash");
      return host(() => ecdsaVerify(hostKey, hash, bytes, signatureBytes));
    }
    return host(() => ed25519Verify(hostKey, bytes, signatureBytes));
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
    const secret = deriveSecretWith(alg, baseKey, length, Boolean(extractable));
    return importDerived(secret, importAlg, Boolean(extractable), usages);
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
    const input: KeyInput = format === "jwk" ? { jwk: parseJwk(plain) } : { raw: plain };
    return importAny(format, input, importAlg, Boolean(extractable), usages);
  }
}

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
