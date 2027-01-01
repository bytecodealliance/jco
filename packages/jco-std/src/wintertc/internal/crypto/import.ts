/**
 * Importing keys, by algorithm.
 */
import { importJwk, importPublicRaw, importSecret, secretLength } from "jco:wintertc/crypto@0.1.0";
import type { Key as HostKey } from "jco:wintertc/crypto@0.1.0";

import { copyBytes } from "../buffers.js";
import { isAesLength, isSupportedCurve, need } from "./algorithm.js";
import type { Normalized } from "./algorithm.js";
import { domError, host } from "./errors.js";
import { aesJwkAlg, checkJwkCommon, hmacJwkAlg, jwkMaterial } from "./jwk.js";
import {
  aesAlgorithm,
  disposeKeyState,
  ecAlgorithm,
  hmacAlgorithm,
  makeKey,
  plainAlgorithm,
  releaseHostKey,
  stateOf,
} from "./key.js";
import type { CryptoKey } from "./key.js";
import type { BufferSource, JsonWebKey, KeyFormat, KeyUsage } from "./types.js";
import { checkUsages, CIPHER_USAGES, DERIVING_USAGES, SIGNING_USAGES } from "./usages.js";

/** A key to import: raw bytes, a JWK, or a secret the host already holds. */
export class KeyInput {
  readonly raw: Uint8Array | null;
  readonly jwk: JsonWebKey | null;
  readonly secret: HostKey | null;

  /**
   * @param raw - The bytes, for every format but `jwk`.
   * @param jwk - The key, for `jwk`.
   * @param secret - A secret key the host derived, in place of `raw`.
   */
  constructor(raw: Uint8Array | null, jwk: JsonWebKey | null, secret: HostKey | null = null) {
    this.raw = raw;
    this.jwk = jwk;
    this.secret = secret;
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
 * @returns The host's key, and its length in bits.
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
): { hostKey: HostKey; bits: number } {
  if (input.secret !== null) {
    return { hostKey: input.secret, bits: secretLength(input.secret) };
  }
  if (format === "raw" && input.raw !== null) {
    const { raw } = input;
    const hostKey = host(() => importSecret(raw, length, extractable));
    return { hostKey, bits: secretLength(hostKey) };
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
  const hostKey = host(() => importJwk("", jwkMaterial(jwk), false, length, extractable));
  const bits = secretLength(hostKey);
  if (alg !== undefined && alg !== jwkAlg(bits)) {
    releaseHostKey(hostKey);
    throw domError("DataError", 'JWK "alg" does not match the algorithm');
  }
  return { hostKey, bits };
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
  checkUsages(usages, SIGNING_USAGES);
  const hash = need(alg.hash, "hash");
  const { hostKey, bits } = importSymmetric(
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
    releaseHostKey(hostKey);
    throw domError("DataError", "HMAC key must not be empty");
  }
  return makeKey("secret", extractable, hmacAlgorithm(hash, bits), usages, hostKey);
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
  checkUsages(usages, CIPHER_USAGES);
  const { hostKey, bits } = importSymmetric(
    "AES-GCM",
    format,
    input,
    0,
    "enc",
    aesJwkAlg,
    extractable,
    usages,
  );
  if (!isAesLength(bits)) {
    releaseHostKey(hostKey);
    throw domError("DataError", "AES key must be 128, 192 or 256 bits");
  }
  return makeKey("secret", extractable, aesAlgorithm(bits), usages, hostKey);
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
  const { raw, secret } = input;
  if (format !== "raw" || (raw === null && secret === null)) {
    throw domError("NotSupportedError", `${name} keys can only be imported as raw`);
  }
  checkUsages(usages, DERIVING_USAGES);
  if (extractable) {
    throw domError("SyntaxError", `${name} keys cannot be extractable`);
  }
  const hostKey = secret ?? host(() => importSecret(raw ?? new Uint8Array(0), 0, false));
  return makeKey("secret", false, plainAlgorithm(name), usages, hostKey);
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
  const namedCurve = need(alg.namedCurve, "namedCurve");
  if (format === "raw" && input.raw !== null) {
    checkUsages(usages, ["verify"]);
    if (!isSupportedCurve(namedCurve)) {
      throw domError("NotSupportedError", `Curve "${namedCurve}" is not supported`);
    }
    const { raw } = input;
    const hostKey = host(() => importPublicRaw(namedCurve, raw));
    return makeKey("public", extractable, ecAlgorithm(namedCurve), usages, hostKey);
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
  const hostKey = host(() => importJwk(namedCurve, jwkMaterial(jwk), isPrivate, 0, extractable));
  return makeKey(
    isPrivate ? "private" : "public",
    extractable,
    ecAlgorithm(namedCurve),
    usages,
    hostKey,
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
  const privateUsages: KeyUsage[] = signing ? ["sign"] : DERIVING_USAGES;
  const publicUsages: KeyUsage[] = signing ? ["verify"] : [];
  if (format === "raw" && input.raw !== null) {
    checkUsages(usages, publicUsages);
    const { raw } = input;
    const hostKey = host(() => importPublicRaw(name, raw));
    return makeKey("public", extractable, plainAlgorithm(name), usages, hostKey);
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
  const hostKey = host(() => importJwk(name, jwkMaterial(jwk), isPrivate, 0, extractable));
  return makeKey(
    isPrivate ? "private" : "public",
    extractable,
    plainAlgorithm(name),
    usages,
    hostKey,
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

/**
 * Make a key of a secret the host derived, as `importAny` does of raw bytes. The host discards
 * the secret if the key can't be made.
 *
 * @param secret - The host's secret key.
 * @param alg - The algorithm normalized for `importKey`.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
export function importDerived(
  secret: HostKey,
  alg: Normalized,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  try {
    return importAny("raw", new KeyInput(null, null, secret), alg, extractable, usages);
  } catch (error) {
    releaseHostKey(secret);
    throw error;
  }
}
