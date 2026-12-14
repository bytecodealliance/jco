/**
 * UTF-8 encoding and decoding, and strings built from bytes.
 *
 * JavaScript loops are slow in the interpreters these modules run on, so whole runs of bytes or code
 * units are turned into strings with one `String.fromCharCode` call.
 */

/** Code units per `String.fromCharCode` call, to bound argument counts. */
const CHUNK = 4096;

/**
 * Build a string from UTF-16 code units; bytes give a byte string (an "isomorphic decode").
 *
 * @param units - The code units.
 * @returns The string.
 */
export function stringFromCodeUnits(units: Uint8Array | Uint16Array): string {
  let out = "";
  for (let start = 0; start < units.length; start += CHUNK) {
    // `Reflect.apply` reads the array directly; spreading it would iterate it first.
    out += Reflect.apply(String.fromCharCode, null, units.subarray(start, start + CHUNK));
  }
  return out;
}

/** How much of a string was encoded, and into how many bytes. */
export interface EncodeResult {
  read: number;
  written: number;
}

/**
 * UTF-8 encode `source` into `destination` until either runs out, never splitting a code point.
 * Lone surrogates are encoded as U+FFFD.
 *
 * @param source - The string.
 * @param destination - The output buffer.
 * @returns UTF-16 code units read and bytes written.
 */
export function utf8EncodeInto(source: string, destination: Uint8Array): EncodeResult {
  const length = source.length;
  const capacity = destination.length;
  let read = 0;
  let written = 0;
  while (read < length) {
    const unit = source.charCodeAt(read);
    if (unit < 0x80) {
      if (written >= capacity) {
        break;
      }
      destination[written++] = unit;
      read++;
      continue;
    }

    let point = source.codePointAt(read) ?? 0xfffd;
    const units = point > 0xffff ? 2 : 1;
    if (point >= 0xd800 && point <= 0xdfff) {
      point = 0xfffd;
    }

    if (point < 0x800) {
      if (written + 2 > capacity) {
        break;
      }
      destination[written++] = 0xc0 | (point >> 6);
    } else if (point < 0x10000) {
      if (written + 3 > capacity) {
        break;
      }
      destination[written++] = 0xe0 | (point >> 12);
      destination[written++] = 0x80 | ((point >> 6) & 0x3f);
    } else {
      if (written + 4 > capacity) {
        break;
      }
      destination[written++] = 0xf0 | (point >> 18);
      destination[written++] = 0x80 | ((point >> 12) & 0x3f);
      destination[written++] = 0x80 | ((point >> 6) & 0x3f);
    }
    destination[written++] = 0x80 | (point & 0x3f);
    read += units;
  }
  return { read, written };
}

/**
 * UTF-8 encode a string. Lone surrogates are encoded as U+FFFD.
 *
 * @param source - The string.
 * @returns The bytes.
 */
export function utf8Encode(source: string): Uint8Array {
  // At most three bytes per UTF-16 code unit.
  const out = new Uint8Array(source.length * 3);
  return out.slice(0, utf8EncodeInto(source, out).written);
}

/**
 * Concatenate byte arrays into one.
 *
 * @param chunks - The arrays, in order.
 * @returns A new array holding all their bytes.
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

/** The WHATWG streaming UTF-8 decoder: every maximal ill-formed subsequence is one error. */
export class Utf8Decoder {
  /** Continuation bytes still needed, the code point so far, and the next byte's allowed range. */
  #needed: number = 0;
  #point: number = 0;
  #lower: number = 0x80;
  #upper: number = 0xbf;

  /**
   * Decode the next chunk. A byte order mark is decoded like any other character.
   *
   * @param bytes - The bytes of this chunk.
   * @param flush - Whether this is the end of the stream.
   * @param fatal - Whether malformed input throws instead of becoming U+FFFD.
   * @returns The decoded text.
   * @throws `TypeError` on malformed input when `fatal`.
   */
  decode(bytes: Uint8Array, flush: boolean, fatal: boolean): string {
    const length = bytes.length;
    let out = "";
    // Code units of the current stretch of non-ASCII text; room for one extra surrogate pair.
    let units: Uint16Array | null = null;
    let count = 0;
    let i = 0;

    while (i < length) {
      if (this.#needed === 0) {
        // Append a run of ASCII bytes with one call.
        const start = i;
        while (i < length && (bytes[i] as number) < 0x80) {
          i++;
        }
        if (i > start) {
          if (units !== null && i - start < 16 && count + i - start <= CHUNK) {
            // Too short to be worth its own string.
            for (let at = start; at < i; at++) {
              units[count++] = bytes[at] as number;
            }
          } else {
            if (units !== null && count > 0) {
              out += stringFromCodeUnits(units.subarray(0, count));
              count = 0;
            }
            out += stringFromCodeUnits(bytes.subarray(start, i));
          }
          if (i >= length) {
            break;
          }
        }
      }

      units ??= new Uint16Array(CHUNK + 2);
      const byte = bytes[i] as number;
      if (this.#needed === 0) {
        i++;
        if (!this.#start(byte)) {
          units[count++] = malformed(fatal);
        }
      } else if (byte < this.#lower || byte > this.#upper) {
        // Malformed: report it and reprocess this byte as a fresh lead byte.
        this.reset();
        units[count++] = malformed(fatal);
      } else {
        i++;
        this.#lower = 0x80;
        this.#upper = 0xbf;
        this.#point = (this.#point << 6) | (byte & 0x3f);
        this.#needed--;
        if (this.#needed === 0) {
          const point = this.#point;
          if (point > 0xffff) {
            units[count++] = 0xd7c0 + (point >> 10);
            units[count++] = 0xdc00 | (point & 0x3ff);
          } else {
            units[count++] = point;
          }
        }
      }

      if (count >= CHUNK) {
        out += stringFromCodeUnits(units.subarray(0, count));
        count = 0;
      }
    }

    if (units !== null && count > 0) {
      out += stringFromCodeUnits(units.subarray(0, count));
    }
    if (flush && this.#needed !== 0) {
      this.reset();
      out += String.fromCharCode(malformed(fatal));
    }
    return out;
  }

  /**
   * Begin a multi-byte sequence.
   *
   * @param byte - The lead byte, 0x80 or above.
   * @returns Whether it is a valid lead byte.
   */
  #start(byte: number): boolean {
    if (byte >= 0xc2 && byte <= 0xdf) {
      this.#needed = 1;
      this.#point = byte & 0x1f;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      if (byte === 0xe0) {
        this.#lower = 0xa0;
      }
      if (byte === 0xed) {
        this.#upper = 0x9f;
      }
      this.#needed = 2;
      this.#point = byte & 0xf;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      if (byte === 0xf0) {
        this.#lower = 0x90;
      }
      if (byte === 0xf4) {
        this.#upper = 0x8f;
      }
      this.#needed = 3;
      this.#point = byte & 0x7;
    } else {
      return false;
    }
    return true;
  }

  /** Forget any partial sequence. */
  reset(): void {
    this.#needed = 0;
    this.#point = 0;
    this.#lower = 0x80;
    this.#upper = 0xbf;
  }
}

/**
 * Handle malformed input: throw when fatal, otherwise replace it.
 *
 * @param fatal - Whether malformed input throws.
 * @returns U+FFFD.
 * @throws `TypeError` when `fatal`.
 */
function malformed(fatal: boolean): number {
  if (fatal) {
    throw new TypeError("The encoded data was not valid for encoding utf-8");
  }
  return 0xfffd;
}
