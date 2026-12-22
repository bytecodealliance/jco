/**
 * Base64 on bytes. `Uint8Array.fromBase64` and `toBase64` are many times faster than JavaScript
 * loops in an interpreter, so they are used when the engine has them.
 */

/** The base64 alphabet, indexed by 6-bit value. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `Uint8Array`'s base64 methods, which the ES2024 library doesn't declare. */
interface NativeBase64 {
  fromBase64?: (data: string) => Uint8Array;
  prototype: { toBase64?: () => string };
}

/**
 * Forgiving-base64 decode (Infra § 4.6): ASCII whitespace is ignored and padding is optional.
 *
 * @param data - The base64 text.
 * @returns The bytes, or `null` if `data` is not valid base64.
 */
export function base64Decode(data: string): Uint8Array | null {
  const native = Uint8Array as unknown as NativeBase64;
  if (typeof native.fromBase64 !== "function") {
    return base64DecodeFallback(data);
  }
  try {
    // The default options are forgiving-base64 decode.
    return native.fromBase64(data);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

/**
 * Encode bytes as base64, with padding.
 *
 * @param bytes - The bytes.
 * @returns The base64 text.
 */
export function base64Encode(bytes: Uint8Array): string {
  const { toBase64 } = (Uint8Array as unknown as NativeBase64).prototype;
  return typeof toBase64 === "function"
    ? Reflect.apply(toBase64, bytes, [])
    : base64EncodeFallback(bytes);
}

/**
 * {@link base64Decode} for engines without `Uint8Array.fromBase64`.
 *
 * @param data - The base64 text.
 * @returns The bytes, or `null` if `data` is not valid base64.
 */
export function base64DecodeFallback(data: string): Uint8Array | null {
  const input = data.replace(/[\t\n\f\r ]+/g, "");

  // Up to two trailing `=` are allowed when the length is a multiple of 4.
  let length = input.length;
  if (length % 4 === 0 && input.endsWith("=")) {
    length -= input.endsWith("==") ? 2 : 1;
  }
  if (length % 4 === 1) {
    return null;
  }

  const out = new Uint8Array(Math.floor((length * 3) / 4));
  let written = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < length; i++) {
    const value = sextet(input.charCodeAt(i));
    if (value < 0) {
      return null;
    }
    buffer = ((buffer << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = buffer >> bits;
    }
  }
  // Leftover bits are discarded.
  return out;
}

/**
 * {@link base64Encode} for engines without `Uint8Array.prototype.toBase64`.
 *
 * @param bytes - The bytes.
 * @returns The base64 text.
 */
export function base64EncodeFallback(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const left = bytes.length - i;
    const triple = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += ALPHABET.charAt(triple >> 18) + ALPHABET.charAt((triple >> 12) & 0x3f);
    out += left > 1 ? ALPHABET.charAt((triple >> 6) & 0x3f) : "=";
    out += left > 2 ? ALPHABET.charAt(triple & 0x3f) : "=";
  }
  return out;
}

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
