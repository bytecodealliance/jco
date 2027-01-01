/**
 * JSON Web Keys: the checks on import, and export.
 */
import { exportJwk as hostExportJwk } from "jco:wintertc/crypto@0.1.0";
import type { JwkMaterial } from "jco:wintertc/crypto@0.1.0";

import { Utf8Decoder, utf8Encode } from "../utf8.js";
import { need } from "./algorithm.js";
import { domError, host } from "./errors.js";
import { hostKeyOf, stateOf } from "./key.js";
import type { CryptoKey } from "./key.js";
import type { JsonWebKey, KeyUsage } from "./types.js";

/**
 * The JWK `alg` of an HMAC key with the hash `name`.
 *
 * @param name - The registered hash name.
 * @returns The JWK algorithm name.
 */
export function hmacJwkAlg(name: string): string {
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
 * The JWK `alg` of an AES-GCM key of `bits` bits.
 *
 * @param bits - The key length.
 * @returns The JWK algorithm name.
 */
export function aesJwkAlg(bits: number): string {
  return `A${String(bits)}GCM`;
}

/**
 * The checks every JWK import makes on `use`, `key_ops` and `ext`.
 *
 * @param jwk - The key.
 * @param use - The `use` value this key type allows.
 * @param usages - The usages requested.
 * @param extractable - Whether the key is to be extractable.
 * @throws `DataError` when a check fails.
 */
export function checkJwkCommon(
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
 * The key-material members of a JWK, for the host.
 *
 * @param jwk - The key.
 * @returns The members.
 */
export function jwkMaterial(jwk: JsonWebKey): JwkMaterial {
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
export function finishJwk(jwk: JsonWebKey, key: CryptoKey): void {
  const state = stateOf(key);
  jwk.key_ops = state.usages.slice();
  jwk.ext = state.extractable;
}

/**
 * The JWK export of a key.
 *
 * @param key - The key.
 * @returns The JWK.
 */
export function exportJwk(key: CryptoKey): JsonWebKey {
  const state = stateOf(key);
  const hostKey = hostKeyOf(key);
  const material = host(() => hostExportJwk(hostKey));
  const name = state.algorithm.name;
  const jwk: JsonWebKey = {};
  if (name === "HMAC" || name === "AES-GCM") {
    jwk.kty = "oct";
    jwk.k = material.k;
    jwk.alg =
      name === "HMAC"
        ? hmacJwkAlg(need(state.algorithm.hash, "hash"))
        : aesJwkAlg(need(state.algorithm.length, "length"));
  } else if (name === "ECDSA") {
    jwk.kty = "EC";
    jwk.crv = need(state.algorithm.namedCurve, "namedCurve");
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
 * Serialize a JWK to UTF-8 JSON, for `wrapKey`.
 *
 * @param jwk - The key.
 * @returns The bytes.
 */
export function serializeJwk(jwk: JsonWebKey): Uint8Array {
  return utf8Encode(JSON.stringify(jwk));
}

/**
 * Parse UTF-8 JSON into a JWK, for `unwrapKey`.
 *
 * @param bytes - The bytes.
 * @returns The key.
 * @throws `DataError` if the bytes are not a JSON object.
 */
export function parseJwk(bytes: Uint8Array): JsonWebKey {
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
