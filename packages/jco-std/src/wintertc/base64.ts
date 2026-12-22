/**
 * `atob()` and `btoa()` (HTML § 8.3), on top of forgiving-base64 (Infra § 4.6).
 *
 * Both work on "binary strings", whose code units are all at most 0xFF.
 *
 * Arguments are converted as WebIDL `DOMString` conversion does, so values from untyped callers
 * become strings, and symbols and missing arguments throw a `TypeError`.
 *
 * Spec deviations: none.
 */
import { DOMException } from "./dom-exception.js";
import { base64Decode, base64Encode } from "./internal/base64.js";
import { stringFromCodeUnits } from "./internal/utf8.js";
import { toDOMString } from "./internal/webidl.js";

/**
 * Decode base64 to a binary string, using forgiving-base64 decode: ASCII whitespace is ignored and
 * padding is optional.
 *
 * @param data - The base64 text.
 * @returns One code unit (0-255) per decoded byte.
 * @throws `InvalidCharacterError` `DOMException` if `data` is not valid base64.
 */
export function atob(data: string): string {
  // oxlint-disable-next-line prefer-rest-params -- a rest parameter would make `atob.length` 0
  requireArgument("atob", arguments.length);
  const bytes = base64Decode(toDOMString(data));
  if (bytes === null) {
    throw new DOMException(
      "The string to be decoded is not correctly encoded.",
      "InvalidCharacterError",
    );
  }
  return stringFromCodeUnits(bytes);
}

/**
 * Encode a binary string as base64.
 *
 * @param data - A string whose code units are all at most 0xFF.
 * @returns The base64 text, with padding.
 * @throws `InvalidCharacterError` `DOMException` if a code unit is above 0xFF.
 */
export function btoa(data: string): string {
  // oxlint-disable-next-line prefer-rest-params -- a rest parameter would make `btoa.length` 0
  requireArgument("btoa", arguments.length);
  const input = toDOMString(data);
  const bytes = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const unit = input.charCodeAt(i);
    if (unit > 0xff) {
      throw new DOMException(
        "The string to be encoded contains characters outside of the Latin1 range.",
        "InvalidCharacterError",
      );
    }
    bytes[i] = unit;
  }
  return base64Encode(bytes);
}

/**
 * Reject a call without its required argument, as WebIDL does. An explicit `undefined` is allowed.
 *
 * @param name - The function's name, for the message.
 * @param count - How many arguments it was called with.
 * @throws `TypeError` if there are none.
 */
function requireArgument(name: string, count: number): void {
  if (count === 0) {
    throw new TypeError(`Failed to execute '${name}': 1 argument required, but only 0 present`);
  }
}
