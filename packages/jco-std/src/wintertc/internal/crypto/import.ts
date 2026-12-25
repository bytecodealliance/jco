/**
 * Importing keys, by algorithm.
 */
import {
  describeKey,
  freeKey,
  importJwk,
  importPublicRaw,
  importSecret,
} from "jco:wintertc/crypto@0.1.0";

import { copyBytes } from "../buffers.js";
import { isSupportedCurve } from "./algorithm.js";
import type { Normalized } from "./algorithm.js";
import { domError, keyOf } from "./errors.js";
import { aesJwkAlg, checkJwkCommon, hmacJwkAlg, jwkMaterial } from "./jwk.js";
import {
  aesAlgorithm,
  disposeKeyState,
  ecAlgorithm,
  hmacAlgorithm,
  makeKey,
  plainAlgorithm,
  stateOf,
} from "./key.js";
import type { CryptoKey } from "./key.js";
import type { BufferSource, JsonWebKey, KeyFormat, KeyUsage } from "./types.js";
import { checkUsages } from "./usages.js";

/** A raw or JWK key to import. */
export class KeyInput {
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
export function rejectDerFormats(format: KeyFormat): void {
  if (format === "spki" || format === "pkcs8") {
    throw domError("NotSupportedError", `Format "${format}" is not supported`);
  }
}

/**
 * Check a key format value from untyped code.
 *
 * @param format - The format.
 * @throws `TypeError` if it isn't a `KeyFormat`.
 */
export function checkFormat(format: KeyFormat): void {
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
export function keyInput(format: KeyFormat, keyData: BufferSource | JsonWebKey): KeyInput {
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
  return new KeyInput(copyBytes(keyData, "keyData"), null);
}

/**
 * The length in bits of a secret key in the component.
 *
 * @param handle - The key handle.
 * @returns The length.
 */
export function secretBits(handle: number): number {
  return describeKey(handle).lengthBits;
}

/**
 * Import the material of an HMAC or AES-GCM key.
 *
 * @param name - The algorithm name.
 * @param format - The format.
 * @param input - The key data.
 * @param length - The key length in bits, or 0 for all of the key data.
 * @param jwkUse - The JWK `use` the algorithm allows.
 * @param jwkAlg - The JWK `alg` for a key of the given length in bits.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The component's key handle, and the key's length in bits.
 */
export function importSymmetric(
  name: string,
  format: KeyFormat,
  input: KeyInput,
  length: number,
  jwkUse: string,
  jwkAlg: (bits: number) => string,
  extractable: boolean,
  usages: KeyUsage[],
): { handle: number; bits: number } {
  if (format === "raw" && input.raw !== null) {
    const handle = keyOf(importSecret(input.raw, length, extractable));
    return { handle, bits: secretBits(handle) };
  }
  if (format !== "jwk" || input.jwk === null) {
    rejectDerFormats(format);
    throw domError("NotSupportedError", `Format "${format}" is not supported for ${name}`);
  }
  const jwk = input.jwk;
  if (jwk.kty !== "oct") {
    throw domError("DataError", 'JWK "kty" must be "oct"');
  }
  if (jwk.k === undefined) {
    throw domError("DataError", 'JWK "k" is missing');
  }
  checkJwkCommon(jwk, jwkUse, usages, extractable);
  const { alg } = jwk;
  const handle = keyOf(importJwk("", jwkMaterial(jwk), false, length, extractable));
  const bits = secretBits(handle);
  if (alg !== undefined && alg !== jwkAlg(bits)) {
    freeKey(handle);
    throw domError("DataError", 'JWK "alg" does not match the algorithm');
  }
  return { handle, bits };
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
export function importHmac(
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
  const { handle, bits } = importSymmetric(
    "HMAC",
    format,
    input,
    alg.length ?? 0,
    "sig",
    () => hmacJwkAlg(hash),
    extractable,
    usages,
  );
  if (bits === 0) {
    freeKey(handle);
    throw domError("DataError", "HMAC key must not be empty");
  }
  return makeKey("secret", extractable, hmacAlgorithm(hash, bits), usages, handle);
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
export function importAes(
  format: KeyFormat,
  input: KeyInput,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  checkUsages(usages, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
  const { handle, bits } = importSymmetric(
    "AES-GCM",
    format,
    input,
    0,
    "enc",
    aesJwkAlg,
    extractable,
    usages,
  );
  if (bits !== 128 && bits !== 192 && bits !== 256) {
    freeKey(handle);
    throw domError("DataError", "AES key must be 128, 192 or 256 bits");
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
export function importKdf(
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
    keyOf(importSecret(input.raw, 0, false)),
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
export function importEcdsa(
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
  const handle = keyOf(importJwk(namedCurve, jwkMaterial(jwk), isPrivate, 0, extractable));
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
export function importOkp(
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
  const handle = keyOf(importJwk(name, jwkMaterial(jwk), isPrivate, 0, extractable));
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
export function importAny(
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
