/**
 * `TextEncoder` and `TextDecoder` (Encoding § 7).
 *
 * UTF-8 is implemented here. Every other label from the Encoding standard is recognised, and its
 * decoder is requested from `openLegacyDecoder` (`internal/legacy-decoder.ts`), which throws a
 * `RangeError` until the `jco:wintertc/encoding` component is plugged in there.
 *
 * Spec deviations:
 * - Non-UTF-8 encodings throw `RangeError` from the constructor until a decoder is plugged in.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import { LegacyDecoder, openLegacyDecoder } from "./internal/legacy-decoder.js";
import { stringFromCodePoints, toDOMString } from "./internal/utf8.js";

/**
 * The WebIDL `AllowSharedBufferSource` type: an `ArrayBuffer`, a `SharedArrayBuffer`, or a view
 * (typed array or `DataView`) on either.
 */
export type AllowSharedBufferSource = ArrayBuffer | SharedArrayBuffer | ArrayBufferView;

/**
 * The Encoding standard's label table: each entry is an encoding name followed by its labels,
 * separated by spaces.
 */
const ENCODINGS: string[] = [
  "UTF-8 unicode-1-1-utf-8 unicode11utf8 unicode20utf8 utf-8 utf8 x-unicode20utf8",
  "IBM866 866 cp866 csibm866 ibm866",
  "ISO-8859-2 csisolatin2 iso-8859-2 iso-ir-101 iso8859-2 iso88592 iso_8859-2 iso_8859-2:1987 l2 latin2",
  "ISO-8859-3 csisolatin3 iso-8859-3 iso-ir-109 iso8859-3 iso88593 iso_8859-3 iso_8859-3:1988 l3 latin3",
  "ISO-8859-4 csisolatin4 iso-8859-4 iso-ir-110 iso8859-4 iso88594 iso_8859-4 iso_8859-4:1988 l4 latin4",
  "ISO-8859-5 csisolatincyrillic cyrillic iso-8859-5 iso-ir-144 iso8859-5 iso88595 iso_8859-5 iso_8859-5:1988",
  "ISO-8859-6 arabic asmo-708 csiso88596e csiso88596i csisolatinarabic ecma-114 iso-8859-6 iso-8859-6-e iso-8859-6-i iso-ir-127 iso8859-6 iso88596 iso_8859-6 iso_8859-6:1987",
  "ISO-8859-7 csisolatingreek ecma-118 elot_928 greek greek8 iso-8859-7 iso-ir-126 iso8859-7 iso88597 iso_8859-7 iso_8859-7:1987 sun_eu_greek",
  "ISO-8859-8 csiso88598e csisolatinhebrew hebrew iso-8859-8 iso-8859-8-e iso-ir-138 iso8859-8 iso88598 iso_8859-8 iso_8859-8:1988 visual",
  "ISO-8859-8-I csiso88598i iso-8859-8-i logical",
  "ISO-8859-10 csisolatin6 iso-8859-10 iso-ir-157 iso8859-10 iso885910 l6 latin6",
  "ISO-8859-13 iso-8859-13 iso8859-13 iso885913",
  "ISO-8859-14 iso-8859-14 iso8859-14 iso885914",
  "ISO-8859-15 csisolatin9 iso-8859-15 iso8859-15 iso885915 iso_8859-15 l9",
  "ISO-8859-16 iso-8859-16",
  "KOI8-R cskoi8r koi koi8 koi8-r koi8_r",
  "KOI8-U koi8-ru koi8-u",
  "macintosh csmacintosh mac macintosh x-mac-roman",
  "windows-874 dos-874 iso-8859-11 iso8859-11 iso885911 tis-620 windows-874",
  "windows-1250 cp1250 windows-1250 x-cp1250",
  "windows-1251 cp1251 windows-1251 x-cp1251",
  "windows-1252 ansi_x3.4-1968 ascii cp1252 cp819 csisolatin1 ibm819 iso-8859-1 iso-ir-100 iso8859-1 iso88591 iso_8859-1 iso_8859-1:1987 l1 latin1 us-ascii windows-1252 x-cp1252",
  "windows-1253 cp1253 windows-1253 x-cp1253",
  "windows-1254 cp1254 csisolatin5 iso-8859-9 iso-ir-148 iso8859-9 iso88599 iso_8859-9 iso_8859-9:1989 l5 latin5 windows-1254 x-cp1254",
  "windows-1255 cp1255 windows-1255 x-cp1255",
  "windows-1256 cp1256 windows-1256 x-cp1256",
  "windows-1257 cp1257 windows-1257 x-cp1257",
  "windows-1258 cp1258 windows-1258 x-cp1258",
  "x-mac-cyrillic x-mac-cyrillic x-mac-ukrainian",
  "GBK chinese csgb2312 csiso58gb231280 gb2312 gb_2312 gb_2312-80 gbk iso-ir-58 x-gbk",
  "gb18030 gb18030",
  "Big5 big5 big5-hkscs cn-big5 csbig5 x-x-big5",
  "EUC-JP cseucpkdfmtjapanese euc-jp x-euc-jp",
  "ISO-2022-JP csiso2022jp iso-2022-jp",
  "Shift_JIS csshiftjis ms932 ms_kanji shift-jis shift_jis sjis windows-31j x-sjis",
  "EUC-KR cseuckr csksc56011987 euc-kr iso-ir-149 korean ks_c_5601-1987 ks_c_5601-1989 ksc5601 ksc_5601 windows-949",
  "replacement csiso2022kr hz-gb-2312 iso-2022-cn iso-2022-cn-ext iso-2022-kr replacement",
  "UTF-16BE unicodefffe utf-16be",
  "UTF-16LE csunicode iso-10646-ucs-2 ucs-2 unicode unicodefeff utf-16 utf-16le",
  "x-user-defined x-user-defined",
];

let labelTable: Map<string, string> | null = null;

/**
 * The Encoding standard's "get an encoding": the encoding name for a label.
 *
 * @param label - The label, with surrounding ASCII whitespace and in any ASCII case.
 * @returns The encoding name, or `null` for an unknown label.
 */
export function getEncoding(label: string): string | null {
  if (labelTable === null) {
    const table = new Map<string, string>();
    for (const entry of ENCODINGS) {
      const words = entry.split(" ");
      const name = words[0] ?? "";
      for (let i = 1; i < words.length; i++) {
        table.set(words[i] ?? "", name);
      }
    }
    labelTable = table;
  }
  const name = labelTable.get(asciiLowercase(trimAsciiWhitespace(label)));
  return name === undefined ? null : name;
}

/**
 * Remove leading and trailing ASCII whitespace (TAB, LF, FF, CR, SPACE).
 *
 * @param input - The string.
 * @returns The trimmed string.
 */
function trimAsciiWhitespace(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && isAsciiWhitespace(input.charCodeAt(start))) {
    start++;
  }
  while (end > start && isAsciiWhitespace(input.charCodeAt(end - 1))) {
    end--;
  }
  return input.slice(start, end);
}

/**
 * Whether a code unit is ASCII whitespace.
 *
 * @param unit - The code unit.
 * @returns `true` for TAB, LF, FF, CR and SPACE.
 */
function isAsciiWhitespace(unit: number): boolean {
  return unit === 0x09 || unit === 0x0a || unit === 0x0c || unit === 0x0d || unit === 0x20;
}

/**
 * Lowercase ASCII letters only.
 *
 * @param input - The string.
 * @returns The string with A-Z mapped to a-z.
 */
function asciiLowercase(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const unit = input.charCodeAt(i);
    out += unit >= 0x41 && unit <= 0x5a ? String.fromCodePoint(unit + 0x20) : input.charAt(i);
  }
  return out;
}

/** The result of `TextEncoder.encodeInto()`. */
export interface TextEncoderEncodeIntoResult {
  read: number;
  written: number;
}

/** Encodes strings as UTF-8. */
export class TextEncoder {
  /** Create an encoder. */
  constructor() {}

  /** Always `"utf-8"`. */
  get encoding(): string {
    return "utf-8";
  }

  /** `"TextEncoder"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "TextEncoder";
  }

  /**
   * Encode a string as UTF-8. Lone surrogates become U+FFFD.
   *
   * @param input - The string; defaults to the empty string.
   * @returns The bytes.
   */
  encode(input: string = ""): Uint8Array {
    const text = toDOMString(input);
    const out = new Uint8Array(text.length * 3);
    const result = encodeUtf8Into(text, out);
    return out.slice(0, result.written);
  }

  /**
   * Encode as much of `source` as fits into `destination`, never splitting a code point.
   *
   * @param source - The string.
   * @param destination - The buffer to write to.
   * @returns UTF-16 code units read and bytes written.
   */
  encodeInto(source: string, destination: Uint8Array): TextEncoderEncodeIntoResult {
    if (!(destination instanceof Uint8Array)) {
      throw new TypeError(
        "Failed to execute 'encodeInto': parameter 2 is not of type 'Uint8Array'",
      );
    }
    return encodeUtf8Into(toDOMString(source), destination);
  }
}

/**
 * UTF-8 encode `source` into `destination` until either runs out.
 *
 * @param source - The string.
 * @param destination - The output buffer.
 * @returns Code units read and bytes written.
 */
function encodeUtf8Into(source: string, destination: Uint8Array): TextEncoderEncodeIntoResult {
  const capacity = destination.length;
  let read = 0;
  let written = 0;
  while (read < source.length) {
    let point = source.codePointAt(read) ?? 0xfffd;
    const units = point > 0xffff ? 2 : 1;
    if (point >= 0xd800 && point <= 0xdfff) {
      point = 0xfffd;
    }

    if (point < 0x80) {
      if (written + 1 > capacity) {
        break;
      }
      destination[written++] = point;
    } else if (point < 0x800) {
      if (written + 2 > capacity) {
        break;
      }
      destination[written++] = 0xc0 | (point >> 6);
      destination[written++] = 0x80 | (point & 0x3f);
    } else if (point < 0x10000) {
      if (written + 3 > capacity) {
        break;
      }
      destination[written++] = 0xe0 | (point >> 12);
      destination[written++] = 0x80 | ((point >> 6) & 0x3f);
      destination[written++] = 0x80 | (point & 0x3f);
    } else {
      if (written + 4 > capacity) {
        break;
      }
      destination[written++] = 0xf0 | (point >> 18);
      destination[written++] = 0x80 | ((point >> 12) & 0x3f);
      destination[written++] = 0x80 | ((point >> 6) & 0x3f);
      destination[written++] = 0x80 | (point & 0x3f);
    }
    read += units;
  }
  return { read: read, written: written };
}

/** `TextDecoderOptions` dictionary. */
export interface TextDecoderOptions {
  fatal?: boolean;
  ignoreBOM?: boolean;
}

/** `TextDecodeOptions` dictionary. */
export interface TextDecodeOptions {
  stream?: boolean;
}

/** The WHATWG streaming UTF-8 decoder state. */
class Utf8Decoder {
  private needed: number = 0;
  private seen: number = 0;
  private point: number = 0;
  private lower: number = 0x80;
  private upper: number = 0xbf;

  constructor() {}

  /**
   * Decode bytes into code points.
   *
   * @param bytes - The next chunk.
   * @param flush - Whether this is the end of the stream.
   * @param fatal - Whether errors throw.
   * @param out - Receives the code points.
   * @throws `TypeError` on malformed input when `fatal`.
   */
  decode(bytes: Uint8Array, flush: boolean, fatal: boolean, out: number[]): void {
    let i = 0;
    while (i < bytes.length) {
      const byte = bytes[i] ?? 0;

      if (this.needed === 0) {
        i++;
        if (byte <= 0x7f) {
          out.push(byte);
        } else if (byte >= 0xc2 && byte <= 0xdf) {
          this.needed = 1;
          this.point = byte & 0x1f;
        } else if (byte >= 0xe0 && byte <= 0xef) {
          if (byte === 0xe0) {
            this.lower = 0xa0;
          }
          if (byte === 0xed) {
            this.upper = 0x9f;
          }
          this.needed = 2;
          this.point = byte & 0xf;
        } else if (byte >= 0xf0 && byte <= 0xf4) {
          if (byte === 0xf0) {
            this.lower = 0x90;
          }
          if (byte === 0xf4) {
            this.upper = 0x8f;
          }
          this.needed = 3;
          this.point = byte & 0x7;
        } else {
          error(fatal, out);
        }
      } else if (byte < this.lower || byte > this.upper) {
        // Malformed: report it and reprocess this byte as a fresh lead byte.
        this.reset();
        error(fatal, out);
      } else {
        i++;
        this.lower = 0x80;
        this.upper = 0xbf;
        this.point = (this.point << 6) | (byte & 0x3f);
        this.seen++;
        if (this.seen === this.needed) {
          out.push(this.point);
          this.reset();
        }
      }
    }

    if (flush && this.needed !== 0) {
      this.reset();
      error(fatal, out);
    }
  }

  /** Forget any partial sequence. */
  reset(): void {
    this.needed = 0;
    this.seen = 0;
    this.point = 0;
    this.lower = 0x80;
    this.upper = 0xbf;
  }
}

/**
 * Handle a decoding error: throw when fatal, otherwise emit U+FFFD.
 *
 * @param fatal - Whether errors throw.
 * @param out - The code point output.
 */
function error(fatal: boolean, out: number[]): void {
  if (fatal) {
    throw new TypeError("The encoded data was not valid for encoding utf-8");
  }
  out.push(0xfffd);
}

/** Decodes bytes to strings. */
export class TextDecoder {
  private readonly encodingName: string;
  private readonly fatalFlag: boolean;
  private readonly ignoreBOMFlag: boolean;
  private readonly utf8: Utf8Decoder | null;
  private readonly legacy: LegacyDecoder | null;
  private bomSeen: boolean = false;
  private doNotFlush: boolean = false;

  /**
   * Create a decoder.
   *
   * @param label - An encoding label; defaults to `"utf-8"`.
   * @param options - `fatal` and `ignoreBOM`.
   * @throws `RangeError` for an unknown label, the replacement encoding, or (for now) any encoding
   *   other than UTF-8.
   */
  constructor(label: string = "utf-8", options?: TextDecoderOptions) {
    const text = toDOMString(label);
    const name = getEncoding(text);
    if (name === null || name === "replacement") {
      throw new RangeError(
        `Failed to construct 'TextDecoder': The encoding label provided ('${text}') is invalid.`,
      );
    }
    this.encodingName = name.toLowerCase();
    this.fatalFlag = options !== undefined && options !== null && Boolean(options.fatal);
    this.ignoreBOMFlag = options !== undefined && options !== null && Boolean(options.ignoreBOM);
    if (name === "UTF-8") {
      this.utf8 = new Utf8Decoder();
      this.legacy = null;
    } else {
      this.utf8 = null;
      this.legacy = openLegacyDecoder(name, this.fatalFlag, this.ignoreBOMFlag);
    }
  }

  /** The encoding's name, lowercased, such as `"utf-8"`. */
  get encoding(): string {
    return this.encodingName;
  }

  /** Whether malformed input throws. */
  get fatal(): boolean {
    return this.fatalFlag;
  }

  /** Whether a leading byte order mark is kept. */
  get ignoreBOM(): boolean {
    return this.ignoreBOMFlag;
  }

  /** `"TextDecoder"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "TextDecoder";
  }

  /**
   * Decode bytes. With `stream: true`, an incomplete sequence at the end is kept for the next call.
   *
   * @param input - The bytes; omitted means none.
   * @param options - `stream`.
   * @returns The decoded text.
   * @throws `TypeError` on malformed input when `fatal`, or if `input` is not a buffer source.
   */
  decode(
    input: AllowSharedBufferSource | undefined = undefined,
    options: TextDecodeOptions | undefined = undefined,
  ): string {
    const bytes = bufferSourceBytes(input);
    const stream = options !== undefined && options !== null && Boolean(options.stream);

    if (!this.doNotFlush) {
      if (this.utf8 !== null) {
        this.utf8.reset();
      }
      this.bomSeen = false;
    }
    this.doNotFlush = stream;

    if (this.legacy !== null) {
      return this.legacy.decode(bytes, stream);
    }

    const points: number[] = [];
    const decoder = this.utf8;
    if (decoder !== null) {
      try {
        decoder.decode(bytes, !stream, this.fatalFlag, points);
      } catch (e) {
        // A fatal error ends the stream: the next call starts afresh, BOM handling included.
        this.doNotFlush = false;
        throw e;
      }
    }

    let start = 0;
    if (!this.ignoreBOMFlag && !this.bomSeen && points.length > 0) {
      this.bomSeen = true;
      if (points[0] === 0xfeff) {
        start = 1;
      }
    }
    return stringFromCodePoints(start === 0 ? points : points.slice(start));
  }
}

/**
 * View the bytes of an `AllowSharedBufferSource` argument.
 *
 * @param input - A buffer, a view, or `undefined` for none.
 * @returns The bytes, without copying.
 * @throws `TypeError` for anything else, `null` included.
 */
function bufferSourceBytes(input: unknown): Uint8Array {
  if (input === undefined) {
    return new Uint8Array(0);
  }
  // A view on a detached buffer has length 0, and viewing a detached buffer throws, so empty
  // input is returned without touching the buffer.
  if (ArrayBuffer.isView(input)) {
    return input.byteLength === 0
      ? new Uint8Array(0)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return input.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(input);
  }
  if (typeof SharedArrayBuffer === "function" && input instanceof SharedArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new TypeError(
    "The provided value is not of type '(ArrayBuffer or SharedArrayBuffer or ArrayBufferView)'",
  );
}
