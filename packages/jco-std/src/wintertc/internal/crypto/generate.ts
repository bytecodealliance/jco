/**
 * Generating keys and key pairs.
 */
import {
  generatePrivate,
  generateSecret,
  publicKey as hostPublicKey,
} from "jco:wintertc/crypto@0.1.0";
import type { Key as HostKey } from "jco:wintertc/crypto@0.1.0";

import { blockSizeBits, isAesLength, isSupportedCurve, need } from "./algorithm.js";
import type { Normalized } from "./algorithm.js";
import { domError, host } from "./errors.js";
import {
  aesAlgorithm,
  ecAlgorithm,
  hmacAlgorithm,
  makeKey,
  plainAlgorithm,
  releaseHostKey,
} from "./key.js";
import type { AlgorithmSlot, CryptoKey } from "./key.js";
import type { CryptoKeyPair, KeyUsage } from "./types.js";
import {
  checkUsages,
  CIPHER_USAGES,
  DERIVING_USAGES,
  intersect,
  SIGNING_USAGES,
} from "./usages.js";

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
    checkUsages(usages, SIGNING_USAGES);
    const hash = need(alg.hash, "hash");
    if (alg.length === 0) {
      throw domError("OperationError", "length must not be zero");
    }
    length = alg.length ?? blockSizeBits(hash);
    algorithm = hmacAlgorithm(hash, length);
  } else {
    checkUsages(usages, CIPHER_USAGES);
    if (!isAesLength(alg.length)) {
      throw domError("OperationError", "AES key length must be 128, 192 or 256");
    }
    length = alg.length;
    algorithm = aesAlgorithm(length);
  }
  if (usages.length === 0) {
    throw domError("SyntaxError", "Usages must not be empty for a secret key");
  }
  const hostKey = host(() => generateSecret(length, extractable));
  return makeKey("secret", extractable, algorithm, usages, hostKey);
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
    checkUsages(usages, SIGNING_USAGES);
    const namedCurve = need(alg.namedCurve, "namedCurve");
    if (!isSupportedCurve(namedCurve)) {
      throw domError("NotSupportedError", `Curve "${namedCurve}" is not supported`);
    }
    algorithm = ecAlgorithm(namedCurve);
    publicUsages = intersect(usages, ["verify"]);
    privateUsages = intersect(usages, ["sign"]);
  } else if (alg.name === "Ed25519") {
    checkUsages(usages, SIGNING_USAGES);
    algorithm = plainAlgorithm("Ed25519");
    publicUsages = intersect(usages, ["verify"]);
    privateUsages = intersect(usages, ["sign"]);
  } else {
    checkUsages(usages, DERIVING_USAGES);
    algorithm = plainAlgorithm("X25519");
    publicUsages = [];
    privateUsages = intersect(usages, DERIVING_USAGES);
  }
  if (privateUsages.length === 0) {
    throw domError("SyntaxError", "Usages must not be empty for a private key");
  }
  const curve = algorithm.namedCurve ?? algorithm.name;
  const privateKey = host(() => generatePrivate(curve, extractable));
  let publicKey: HostKey;
  try {
    publicKey = host(() => hostPublicKey(privateKey));
  } catch (error) {
    releaseHostKey(privateKey);
    throw error;
  }

  // Each key exposes its own `algorithm` object, as the spec creates two.
  return {
    publicKey: makeKey("public", true, algorithm, publicUsages, publicKey),
    privateKey: makeKey("private", extractable, algorithm, privateUsages, privateKey),
  };
}
