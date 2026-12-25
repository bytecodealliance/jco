/**
 * Exceptions, and unwrapping the outcomes the crypto component returns.
 */
import type {
  BytesOutcome,
  JwkMaterial,
  JwkOutcome,
  KeyOutcome,
  VerifyOutcome,
} from "jco:wintertc/crypto@0.1.0";

import { DOMException } from "../../dom-exception.js";

/**
 * A `DOMException` with `name`.
 *
 * @param name - The error name, such as `"DataError"`.
 * @param message - The message.
 * @returns The exception.
 */
export function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

/**
 * The exception for a failure reported by the component.
 *
 * @param name - The `DOMException` name the component chose.
 * @param message - The message.
 * @returns The exception to throw.
 */
export function fromComponent(name: string, message: string): DOMException {
  return domError(name === "" ? "OperationError" : name, message);
}

/**
 * Unwrap a component byte outcome.
 *
 * @param outcome - The outcome.
 * @returns The bytes.
 * @throws The failure as a `DOMException`.
 */
export function bytesOf(outcome: BytesOutcome): Uint8Array {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.value;
}

/**
 * Unwrap a component key outcome.
 *
 * @param outcome - The outcome.
 * @returns The key handle.
 * @throws The failure as a `DOMException`.
 */
export function keyOf(outcome: KeyOutcome): number {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.handle;
}

/**
 * Unwrap a component verification outcome.
 *
 * @param outcome - The outcome.
 * @returns Whether the signature is valid.
 * @throws The failure as a `DOMException`.
 */
export function validOf(outcome: VerifyOutcome): boolean {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.valid;
}

/**
 * Unwrap a component JWK outcome.
 *
 * @param outcome - The outcome.
 * @returns The JWK material members; absent ones are empty strings.
 * @throws The failure as a `DOMException`.
 */
export function jwkOf(outcome: JwkOutcome): JwkMaterial {
  if (!outcome.ok) {
    throw fromComponent(outcome.errorName, outcome.message);
  }
  return outcome.material;
}
