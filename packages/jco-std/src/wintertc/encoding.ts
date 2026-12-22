/**
 * `TextEncoder` and `TextDecoder` (Encoding § 7).
 *
 * UTF-8 is implemented here. Every other encoding is decoded by the `jco:wintertc/encoding`
 * component (`internal/legacy-decoder.ts`).
 *
 * Spec deviations:
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import { ComponentDecoder } from "./internal/legacy-decoder.js";
import { Utf8Decoder, utf8EncodeInto } from "./internal/utf8.js";
import { toDictionary, toDOMString } from "./internal/webidl.js";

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
    return out.slice(0, utf8EncodeInto(text, out).written);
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
    return utf8EncodeInto(toDOMString(source), destination);
  }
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

/** Decodes bytes to strings. */
export class TextDecoder {
  readonly #encoding: string;
  readonly #fatal: boolean;
  readonly #ignoreBOM: boolean;
  /** The decoder for UTF-8 (`null` for other encodings), and for everything else. */
  readonly #utf8: Utf8Decoder | null;
  readonly #legacy: ComponentDecoder | null;
  #bomSeen: boolean = false;
  #doNotFlush: boolean = false;

  /**
   * Create a decoder.
   *
   * @param label - An encoding label; defaults to `"utf-8"`.
   * @param options - `fatal` and `ignoreBOM`.
   * @throws `RangeError` for an unknown label or the replacement encoding.
   */
  constructor(label: string = "utf-8", options?: TextDecoderOptions) {
    const text = toDOMString(label);
    const dictionary = toDictionary(options);
    this.#fatal = Boolean(dictionary?.fatal);
    this.#ignoreBOM = Boolean(dictionary?.ignoreBOM);

    const name = getEncoding(text);
    if (name === null || name === "replacement") {
      throw new RangeError(
        `Failed to construct 'TextDecoder': The encoding label provided ('${text}') is invalid.`,
      );
    }
    this.#encoding = name.toLowerCase();
    const isUtf8 = name === "UTF-8";
    this.#utf8 = isUtf8 ? new Utf8Decoder() : null;
    this.#legacy = isUtf8 ? null : new ComponentDecoder(name, this.#fatal, this.#ignoreBOM);
  }

  /** The encoding's name, lowercased, such as `"utf-8"`. */
  get encoding(): string {
    return this.#encoding;
  }

  /** Whether malformed input throws. */
  get fatal(): boolean {
    return this.#fatal;
  }

  /** Whether a leading byte order mark is kept. */
  get ignoreBOM(): boolean {
    return this.#ignoreBOM;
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
    const stream = Boolean(toDictionary(options)?.stream);

    if (!this.#doNotFlush) {
      this.#utf8?.reset();
      this.#bomSeen = false;
    }
    this.#doNotFlush = stream;

    if (this.#legacy !== null) {
      return this.#legacy.decode(bytes, stream);
    }

    let text = "";
    if (this.#utf8 !== null) {
      try {
        text = this.#utf8.decode(bytes, !stream, this.#fatal);
      } catch (e) {
        // A fatal error ends the stream: the next call starts afresh, BOM handling included.
        this.#doNotFlush = false;
        throw e;
      }
    }

    if (!this.#ignoreBOM && !this.#bomSeen && text !== "") {
      this.#bomSeen = true;
      if (text.charCodeAt(0) === 0xfeff) {
        return text.slice(1);
      }
    }
    return text;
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
