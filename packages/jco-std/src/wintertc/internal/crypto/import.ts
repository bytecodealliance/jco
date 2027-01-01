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
import { disposeKeyState, makeKey, releaseHostKey, stateOf } from "./key.js";
import type { AlgorithmSlot, CryptoKey } from "./key.js";
import type { BufferSource, JsonWebKey, KeyFormat, KeyUsage } from "./types.js";
import { checkUsages, CIPHER_USAGES, DERIVING_USAGES, SIGNING_USAGES } from "./usages.js";

/** A key to import: one of its bytes, a JWK, or a secret key the host derived and holds. */
export interface KeyInput {
  /** The bytes, for every format but `jwk`. */
  readonly raw?: Uint8Array;
  /** The key, for `jwk`. */
  readonly jwk?: JsonWebKey;
  /** A secret key of the host's, in place of `raw`. */
  readonly secret?: HostKey;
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
    return { jwk: keyData };
  }
  return { raw: copyBytes(keyData, "keyData") };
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
  const { raw, jwk, secret } = input;
  if (secret !== undefined) {
    return { hostKey: secret, bits: secretLength(secret) };
  }
  if (format === "raw" && raw !== undefined) {
    const hostKey = host(() => importSecret(raw, length, extractable));
    return { hostKey, bits: secretLength(hostKey) };
  }
  if (format !== "jwk" || jwk === undefined) {
    rejectDerFormats(format);
    throw domError("NotSupportedError", `Format "${format}" is not supported for ${name}`);
  }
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
  return makeKey("secret", extractable, { name: "HMAC", length: bits, hash }, usages, hostKey);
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
  return makeKey("secret", extractable, { name: "AES-GCM", length: bits }, usages, hostKey);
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
  if (format !== "raw" || (raw === undefined && secret === undefined)) {
    throw domError("NotSupportedError", `${name} keys can only be imported as raw`);
  }
  checkUsages(usages, DERIVING_USAGES);
  if (extractable) {
    throw domError("SyntaxError", `${name} keys cannot be extractable`);
  }
  const hostKey = secret ?? host(() => importSecret(raw ?? new Uint8Array(0), 0, false));
  return makeKey("secret", false, { name }, usages, hostKey);
}

/** How an asymmetric algorithm imports its keys. */
interface AsymmetricImport {
  /** The key algorithm. */
  readonly algorithm: AlgorithmSlot;
  /** The curve, as the host and a JWK's `crv` name it. */
  readonly curve: string;
  /** The JWK `kty`. */
  readonly kty: string;
  /** The JWK `use`. */
  readonly use: string;
  /** The JWK `alg` values a key may have; none for any. */
  readonly algs: readonly string[];
  /** Whether a JWK has a `y` member. */
  readonly hasY: boolean;
  /** What a private key may be used for. */
  readonly privateUsages: KeyUsage[];
  /** What a public key may be used for. */
  readonly publicUsages: KeyUsage[];
}

/**
 * How ECDSA imports keys on a curve.
 *
 * @param namedCurve - The curve.
 * @returns The description.
 */
function ecdsaImport(namedCurve: string): AsymmetricImport {
  return {
    algorithm: { name: "ECDSA", namedCurve },
    curve: namedCurve,
    kty: "EC",
    use: "sig",
    algs: [namedCurve === "P-256" ? "ES256" : "ES384"],
    hasY: true,
    privateUsages: ["sign"],
    publicUsages: ["verify"],
  };
}

/**
 * How Ed25519 and X25519 import keys.
 *
 * @param name - `"Ed25519"` or `"X25519"`.
 * @returns The description.
 */
function okpImport(name: string): AsymmetricImport {
  const signing = name === "Ed25519";
  return {
    algorithm: { name },
    curve: name,
    kty: "OKP",
    use: signing ? "sig" : "enc",
    algs: signing ? ["Ed25519", "EdDSA"] : [],
    hasY: false,
    privateUsages: signing ? ["sign"] : DERIVING_USAGES,
    publicUsages: signing ? ["verify"] : [],
  };
}

/**
 * Check that the host has an ECDSA curve, before asking it for a key on one.
 *
 * @param namedCurve - The curve.
 * @throws `NotSupportedError` for P-521, which the specification has and the host doesn't, and
 *   `DataError` for a curve the specification doesn't have, as it says for key data that can't be
 *   read.
 */
function checkImportCurve(namedCurve: string): void {
  if (isSupportedCurve(namedCurve)) {
    return;
  }
  if (namedCurve === "P-521") {
    throw domError("NotSupportedError", 'Curve "P-521" is not supported');
  }
  throw domError("DataError", `Unknown curve "${namedCurve}"`);
}

/**
 * Import an ECDSA, Ed25519 or X25519 key: a public key from `raw`, and either from `jwk`.
 *
 * @param how - The algorithm's description.
 * @param format - The format.
 * @param input - The key data.
 * @param extractable - Whether a private key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
function importAsymmetric(
  how: AsymmetricImport,
  format: KeyFormat,
  input: KeyInput,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  const { algorithm, curve } = how;
  const { raw, jwk } = input;
  if (format === "raw" && raw !== undefined) {
    checkUsages(usages, how.publicUsages);
    if (how.kty === "EC") {
      checkImportCurve(curve);
    }
    const hostKey = host(() => importPublicRaw(curve, raw));
    return makeKey("public", extractable, algorithm, usages, hostKey);
  }
  if (format !== "jwk" || jwk === undefined) {
    // The usage checks come before parsing, so they still apply to the unsupported formats.
    checkUsages(usages, format === "pkcs8" ? how.privateUsages : how.publicUsages);
    rejectDerFormats(format);
    throw domError(
      "NotSupportedError",
      `Format "${format}" is not supported for ${algorithm.name}`,
    );
  }
  const isPrivate = jwk.d !== undefined;
  checkUsages(usages, isPrivate ? how.privateUsages : how.publicUsages);
  if (jwk.kty !== how.kty) {
    throw domError("DataError", `JWK "kty" must be "${how.kty}"`);
  }
  checkJwkCommon(jwk, how.use, usages, extractable);
  if (jwk.crv !== curve) {
    throw domError("DataError", `JWK "crv" must be "${curve}"`);
  }
  if (how.kty === "EC") {
    checkImportCurve(curve);
  }
  if (jwk.alg !== undefined && how.algs.length > 0 && how.algs.indexOf(jwk.alg) < 0) {
    throw domError("DataError", `JWK "alg" must be "${how.algs.join('" or "')}"`);
  }
  if (jwk.x === undefined || (how.hasY && jwk.y === undefined)) {
    throw domError("DataError", `JWK "${how.hasY ? 'x" or "y' : "x"}" is missing`);
  }
  const hostKey = host(() => importJwk(curve, jwkMaterial(jwk), isPrivate, 0, extractable));
  return makeKey(isPrivate ? "private" : "public", extractable, algorithm, usages, hostKey);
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
      key = importAsymmetric(
        ecdsaImport(need(alg.namedCurve, "namedCurve")),
        format,
        input,
        extractable,
        usages,
      );
      break;
    default:
      key = importAsymmetric(okpImport(alg.name), format, input, extractable, usages);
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
    return importAny("raw", { secret }, alg, extractable, usages);
  } catch (error) {
    releaseHostKey(secret);
    throw error;
  }
}
