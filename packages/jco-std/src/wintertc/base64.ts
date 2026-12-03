/**
 * `atob()` and `btoa()` (HTML § 8.3), on top of forgiving-base64 (Infra § 4.6).
 *
 * Both work on "binary strings", whose code units are all at most 0xFF. Characters are built with
 * `String.fromCodePoint`, which gives the same result as `String.fromCharCode` for that range.
 *
 * Arguments are converted as WebIDL `DOMString` conversion does, so values from untyped callers
 * become strings and symbols throw a `TypeError`.
 *
 * Spec deviations: none.
 */
import { DOMException } from "./dom-exception.js";
import { toDOMString } from "./internal/utf8.js";

/** The base64 alphabet, indexed by 6-bit value. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * The 6-bit value of a base64 alphabet code unit.
 *
 * @param unit - A UTF-16 code unit.
 * @returns 0-63, or -1 if `unit` is not in the alphabet.
 */
function sextet(unit: number): number {
  if (unit >= 0x41 && unit <= 0x5a) {
    return unit - 0x41;
  }
  if (unit >= 0x61 && unit <= 0x7a) {
    return unit - 0x61 + 26;
  }
  if (unit >= 0x30 && unit <= 0x39) {
    return unit - 0x30 + 52;
  }
  if (unit === 0x2b) {
    return 62;
  }
  if (unit === 0x2f) {
    return 63;
  }
  return -1;
}

/**
 * Decode base64 to a binary string, using forgiving-base64 decode: ASCII whitespace is ignored and
 * padding is optional.
 *
 * @param data - The base64 text.
 * @returns One code unit (0-255) per decoded byte.
 * @throws `InvalidCharacterError` `DOMException` if `data` is not valid base64.
 */
export function atob(data: string): string {
  const input = toDOMString(data);

  // Remove ASCII whitespace.
  const units: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const unit = input.charCodeAt(i);
    if (unit === 0x09 || unit === 0x0a || unit === 0x0c || unit === 0x0d || unit === 0x20) {
      continue;
    }
    units.push(unit);
  }

  // Up to two trailing `=` are allowed when the length is a multiple of 4.
  let length = units.length;
  if (length % 4 === 0 && length > 0 && units[length - 1] === 0x3d) {
    length--;
    if (units[length - 1] === 0x3d) {
      length--;
    }
  }
  if (length % 4 === 1) {
    throw invalid();
  }

  const points: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < length; i++) {
    const value = sextet(units[i] ?? 0);
    if (value < 0) {
      throw invalid();
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 24) {
      points.push((buffer >> 16) & 0xff, (buffer >> 8) & 0xff, buffer & 0xff);
      buffer = 0;
      bits = 0;
    }
  }
  // Leftover bits: 12 give one byte, 18 give two; the remaining low bits are discarded.
  if (bits === 12) {
    points.push((buffer >> 4) & 0xff);
  } else if (bits === 18) {
    points.push((buffer >> 10) & 0xff, (buffer >> 2) & 0xff);
  }
  return fromCodePoints(points);
}

/**
 * Encode a binary string as base64.
 *
 * @param data - A string whose code units are all at most 0xFF.
 * @returns The base64 text, with padding.
 * @throws `InvalidCharacterError` `DOMException` if a code unit is above 0xFF.
 */
export function btoa(data: string): string {
  const input = toDOMString(data);
  let out = "";
  let i = 0;
  while (i < input.length) {
    const b0 = byteAt(input, i);
    const b1 = i + 1 < input.length ? byteAt(input, i + 1) : -1;
    const b2 = i + 2 < input.length ? byteAt(input, i + 2) : -1;
    const triple = (b0 << 16) | ((b1 < 0 ? 0 : b1) << 8) | (b2 < 0 ? 0 : b2);
    out += ALPHABET.charAt((triple >> 18) & 0x3f) + ALPHABET.charAt((triple >> 12) & 0x3f);
    out += b1 < 0 ? "=" : ALPHABET.charAt((triple >> 6) & 0x3f);
    out += b2 < 0 ? "=" : ALPHABET.charAt(triple & 0x3f);
    i += 3;
  }
  return out;
}

/**
 * The byte value of a binary string's code unit.
 *
 * @param input - The string.
 * @param index - The code unit index.
 * @returns The value, 0-255.
 * @throws `InvalidCharacterError` `DOMException` above 0xFF.
 */
function byteAt(input: string, index: number): number {
  const unit = input.charCodeAt(index);
  if (unit > 0xff) {
    throw new DOMException(
      "The string to be encoded contains characters outside of the Latin1 range.",
      "InvalidCharacterError",
    );
  }
  return unit;
}

/**
 * The error for malformed base64.
 *
 * @returns An `InvalidCharacterError` `DOMException`.
 */
function invalid(): DOMException {
  return new DOMException(
    "The string to be decoded is not correctly encoded.",
    "InvalidCharacterError",
  );
}

/**
 * Build a string from code points in bounded chunks.
 *
 * @param points - Code points.
 * @returns The string.
 */
function fromCodePoints(points: number[]): string {
  let out = "";
  for (let start = 0; start < points.length; start += 4096) {
    out += String.fromCodePoint(...points.slice(start, start + 4096));
  }
  return out;
}
