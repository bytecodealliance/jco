/**
 * UTF-8 encoding and decoding on plain strings and byte arrays, shared by the Fetch-family modules
 * (form-urlencoded and multipart parsing, header byte strings, body text).
 *
 * Decoding follows the WHATWG Encoding standard's UTF-8 decoder: every maximal ill-formed
 * subsequence becomes one U+FFFD. Encoding first converts the string to a scalar value string
 * (lone surrogates become U+FFFD), as WebIDL `USVString` conversion does.
 *
 * Also holds the WebIDL string conversions ({@link toDOMString}, {@link toUSVString}) the API
 * classes apply to their arguments.
 */

/** Code units per `String.fromCodePoint` call when building strings, to bound argument counts. */
const CHUNK = 4096;

/**
 * Build a string from code points.
 *
 * @param points - Unicode code points.
 * @returns The string.
 */
export function stringFromCodePoints(points: number[]): string {
  if (points.length <= CHUNK) {
    return String.fromCodePoint(...points);
  }
  let out = "";
  for (let start = 0; start < points.length; start += CHUNK) {
    out += String.fromCodePoint(...points.slice(start, start + CHUNK));
  }
  return out;
}

/**
 * Convert any value to a string as WebIDL's `DOMString` conversion does (ECMAScript `ToString`).
 *
 * @param value - Any value.
 * @returns The string.
 * @throws TypeError for a symbol, which `ToString` rejects.
 */
export function toDOMString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "symbol") {
    throw new TypeError("Cannot convert a Symbol value to a string");
  }
  return String(value);
}

/**
 * Convert any value to a string as WebIDL's `USVString` conversion does: `ToString`, then lone
 * surrogates become U+FFFD.
 *
 * @param value - Any value.
 * @returns The scalar value string.
 * @throws TypeError for a symbol.
 */
export function toUSVString(value: unknown): string {
  return toScalarValueString(toDOMString(value));
}

/**
 * Convert a string to a scalar value string: lone surrogates become U+FFFD.
 *
 * @param input - Any string.
 * @returns The string with every lone surrogate replaced.
 */
export function toScalarValueString(input: string): string {
  // Fast path: most strings have no surrogates at all.
  let hasSurrogate = false;
  for (let i = 0; i < input.length; i++) {
    const unit = input.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdfff) {
      hasSurrogate = true;
      break;
    }
  }
  if (!hasSurrogate) {
    return input;
  }

  const points: number[] = [];
  let i = 0;
  while (i < input.length) {
    const point = input.codePointAt(i) ?? 0xfffd;
    if (point >= 0xd800 && point <= 0xdfff) {
      points.push(0xfffd);
      i += 1;
    } else {
      points.push(point);
      i += point > 0xffff ? 2 : 1;
    }
  }
  return stringFromCodePoints(points);
}

/**
 * Encode a string as UTF-8. Lone surrogates are encoded as U+FFFD.
 *
 * @param input - The string to encode.
 * @returns The UTF-8 bytes.
 */
export function utf8Encode(input: string): Uint8Array {
  // Worst case is three bytes per UTF-16 code unit.
  const out = new Uint8Array(input.length * 3);
  let length = 0;
  let i = 0;
  while (i < input.length) {
    let point = input.codePointAt(i) ?? 0xfffd;
    i += point > 0xffff ? 2 : 1;
    if (point >= 0xd800 && point <= 0xdfff) {
      point = 0xfffd;
    }

    if (point < 0x80) {
      out[length++] = point;
    } else if (point < 0x800) {
      out[length++] = 0xc0 | (point >> 6);
      out[length++] = 0x80 | (point & 0x3f);
    } else if (point < 0x10000) {
      out[length++] = 0xe0 | (point >> 12);
      out[length++] = 0x80 | ((point >> 6) & 0x3f);
      out[length++] = 0x80 | (point & 0x3f);
    } else {
      out[length++] = 0xf0 | (point >> 18);
      out[length++] = 0x80 | ((point >> 12) & 0x3f);
      out[length++] = 0x80 | ((point >> 6) & 0x3f);
      out[length++] = 0x80 | (point & 0x3f);
    }
  }
  return out.slice(0, length);
}

/**
 * Decode UTF-8 bytes, replacing malformed sequences with U+FFFD. A leading byte order mark is
 * removed when `stripBom` is true ("UTF-8 decode") and kept otherwise ("UTF-8 decode without BOM").
 *
 * @param bytes - The bytes to decode.
 * @param stripBom - Whether to drop a leading EF BB BF.
 * @returns The decoded string.
 */
export function utf8Decode(bytes: Uint8Array, stripBom: boolean): string {
  let i = 0;
  if (
    stripBom &&
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    i = 3;
  }

  const points: number[] = [];
  let out = "";

  // The WHATWG UTF-8 decoder state: how many continuation bytes are still needed, the code point
  // built so far, and the allowed range for the next continuation byte.
  let needed = 0;
  let seen = 0;
  let point = 0;
  let lower = 0x80;
  let upper = 0xbf;

  while (i < bytes.length) {
    const byte = bytes[i] ?? 0;

    if (needed === 0) {
      i++;
      if (byte <= 0x7f) {
        points.push(byte);
      } else if (byte >= 0xc2 && byte <= 0xdf) {
        needed = 1;
        point = byte & 0x1f;
      } else if (byte >= 0xe0 && byte <= 0xef) {
        if (byte === 0xe0) {
          lower = 0xa0;
        }
        if (byte === 0xed) {
          upper = 0x9f;
        }
        needed = 2;
        point = byte & 0xf;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        if (byte === 0xf0) {
          lower = 0x90;
        }
        if (byte === 0xf4) {
          upper = 0x8f;
        }
        needed = 3;
        point = byte & 0x7;
      } else {
        points.push(0xfffd);
      }
    } else if (byte < lower || byte > upper) {
      // Malformed: emit U+FFFD and reprocess this byte as a fresh lead byte.
      needed = 0;
      seen = 0;
      point = 0;
      lower = 0x80;
      upper = 0xbf;
      points.push(0xfffd);
    } else {
      i++;
      lower = 0x80;
      upper = 0xbf;
      point = (point << 6) | (byte & 0x3f);
      seen++;
      if (seen === needed) {
        points.push(point);
        needed = 0;
        seen = 0;
        point = 0;
      }
    }

    if (points.length >= CHUNK) {
      out += String.fromCodePoint(...points);
      points.length = 0;
    }
  }
  if (needed !== 0) {
    points.push(0xfffd);
  }
  return out + String.fromCodePoint(...points);
}

/**
 * Concatenate byte arrays.
 *
 * @param chunks - The arrays, in order.
 * @returns One array holding all of their bytes.
 */
export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Convert a string whose code units are all at most 0xFF (a byte string) to bytes.
 *
 * @param input - The byte string.
 * @returns One byte per code unit.
 */
export function byteStringToBytes(input: string): Uint8Array {
  const out = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = input.charCodeAt(i) & 0xff;
  }
  return out;
}

/**
 * Convert bytes to a byte string (one code unit per byte, an "isomorphic decode").
 *
 * @param bytes - The bytes.
 * @returns The byte string.
 */
export function bytesToByteString(bytes: Uint8Array): string {
  const points: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    points.push(bytes[i] ?? 0);
  }
  return stringFromCodePoints(points);
}
