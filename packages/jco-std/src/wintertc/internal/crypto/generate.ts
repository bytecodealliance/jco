/**
 * Generating keys and key pairs.
 */
import {
  generatePrivate,
  generateSecret,
  publicKey as componentPublicKey,
} from "jco:wintertc/crypto@0.1.0";

import { blockSizeBits, isSupportedCurve } from "./algorithm.js";
import type { Normalized } from "./algorithm.js";
import { domError, keyOf } from "./errors.js";
import { aesAlgorithm, ecAlgorithm, hmacAlgorithm, makeKey, plainAlgorithm } from "./key.js";
import type { AlgorithmSlot, CryptoKey } from "./key.js";
import type { CryptoKeyPair, KeyUsage } from "./types.js";
import { checkUsages, intersect } from "./usages.js";

/**
 * Generate a symmetric key.
 *
 * @param alg - The algorithm normalized for `generateKey`.
 * @param extractable - Whether the key is extractable.
 * @param usages - The normalized usages.
 * @returns The key.
 */
export function generateSecretKey(
  alg: Normalized,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKey {
  let algorithm: AlgorithmSlot;
  let length: number;
  if (alg.name === "HMAC") {
    checkUsages(usages, ["sign", "verify"]);
    const hash = alg.hash ?? "SHA-256";
    if (alg.length === 0) {
      throw domError("OperationError", "length must not be zero");
    }
    length = alg.length ?? blockSizeBits(hash);
    algorithm = hmacAlgorithm(hash, length);
  } else {
    checkUsages(usages, ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
    length = alg.length ?? 0;
    if (length !== 128 && length !== 192 && length !== 256) {
      throw domError("OperationError", "AES key length must be 128, 192 or 256");
    }
    algorithm = aesAlgorithm(length);
  }
  if (usages.length === 0) {
    throw domError("SyntaxError", "Usages must not be empty for a secret key");
  }
  const handle = keyOf(generateSecret(length, extractable));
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
export function generateKeyPair(
  alg: Normalized,
  extractable: boolean,
  usages: KeyUsage[],
): CryptoKeyPair {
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
  const privateHandle = keyOf(generatePrivate(curve, extractable));
  const publicHandle = keyOf(componentPublicKey(privateHandle));

  // Each key exposes its own `algorithm` object, as the spec creates two.
  return {
    publicKey: makeKey("public", true, algorithm, publicUsages, publicHandle),
    privateKey: makeKey("private", extractable, algorithm, privateUsages, privateHandle),
  };
}
