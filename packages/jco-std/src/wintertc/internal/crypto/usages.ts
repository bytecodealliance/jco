/**
 * Validating and normalizing key usages.
 */
import { toDOMString } from "../webidl.js";
import { domError } from "./errors.js";
import type { KeyUsage } from "./types.js";

/** Every key usage, in the spec's order. */
export const ALL_USAGES: KeyUsage[] = [
  "encrypt",
  "decrypt",
  "sign",
  "verify",
  "deriveKey",
  "deriveBits",
  "wrapKey",
  "unwrapKey",
];

/** The usages of an HMAC key, and of the keys of a signature key pair. */
export const SIGNING_USAGES: KeyUsage[] = ["sign", "verify"];

/** The usages of an AES-GCM key. */
export const CIPHER_USAGES: KeyUsage[] = ["encrypt", "decrypt", "wrapKey", "unwrapKey"];

/** The usages of an HKDF or PBKDF2 key, and of an X25519 private key. */
export const DERIVING_USAGES: KeyUsage[] = ["deriveKey", "deriveBits"];

/**
 * Usage values the Modern Algorithms draft adds to the `KeyUsage` enum. They are valid enum values
 * (so they are a `SyntaxError` for these algorithms, not a `TypeError`), but no supported
 * algorithm allows them.
 */
export const DRAFT_USAGES: string[] = [
  "encapsulateKey",
  "encapsulateBits",
  "decapsulateKey",
  "decapsulateBits",
];

/**
 * Whether a value is one of the `KeyUsage` values this implementation supports.
 *
 * @param value - The value.
 * @returns `true` for a `KeyUsage`.
 */
export function isKeyUsage(value: unknown): value is KeyUsage {
  for (let i = 0; i < ALL_USAGES.length; i++) {
    if (ALL_USAGES[i] === value) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and normalize key usages: deduplicated, in the spec's order.
 *
 * @param keyUsages - The usages given: any iterable.
 * @returns The normalized usages.
 * @throws `TypeError` for a value that isn't iterable or an element that isn't a `KeyUsage`.
 */
export function normalizeUsages(keyUsages: Iterable<KeyUsage>): KeyUsage[] {
  const given: unknown = keyUsages;
  if (
    typeof given !== "object" ||
    given === null ||
    typeof Reflect.get(given, Symbol.iterator) !== "function"
  ) {
    throw new TypeError("keyUsages is not iterable");
  }

  // WebIDL `sequence<KeyUsage>`: iterate, convert each value to a string and check the enum.
  const usages: KeyUsage[] = [];
  for (const value of keyUsages) {
    const usage = toDOMString(value);
    if (!isKeyUsage(usage) && DRAFT_USAGES.indexOf(usage) < 0) {
      throw new TypeError(`"${usage}" is not a valid key usage`);
    }
    usages.push(usage as KeyUsage);
  }

  // Draft usages stay in the list, after the others, so the algorithm's usage check rejects them.
  const normalized = ALL_USAGES.filter((usage) => usages.indexOf(usage) >= 0);
  for (let i = 0; i < usages.length; i++) {
    const usage = usages[i];
    if (usage !== undefined && DRAFT_USAGES.indexOf(usage) >= 0 && normalized.indexOf(usage) < 0) {
      normalized.push(usage);
    }
  }
  return normalized;
}

/**
 * Throw a `SyntaxError` if `usages` has a value outside `allowed`.
 *
 * @param usages - The usages requested.
 * @param allowed - The usages the key type supports.
 */
export function checkUsages(usages: KeyUsage[], allowed: KeyUsage[]): void {
  for (let i = 0; i < usages.length; i++) {
    const usage = usages[i];
    if (usage !== undefined && allowed.indexOf(usage) < 0) {
      throw domError("SyntaxError", `Usage "${usage}" is not valid for this key`);
    }
  }
}

/**
 * The usages in both lists, in the order of `usages`.
 *
 * @param usages - The usages requested.
 * @param allowed - The usages the key supports.
 * @returns The intersection.
 */
export function intersect(usages: KeyUsage[], allowed: KeyUsage[]): KeyUsage[] {
  return usages.filter((usage) => allowed.indexOf(usage) >= 0);
}
