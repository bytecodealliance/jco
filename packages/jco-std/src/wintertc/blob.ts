/**
 * `Blob` and `File` (File API § 3, § 4).
 *
 * Spec deviations:
 * - The bytes are held in memory, copied once when the blob is built; slices share them.
 * - `endings: "native"` converts line endings to `"\n"` (WASI hosts have no native convention).
 * - `File` without `lastModified` reads `wasi:clocks/system-clock`, so the component imports it.
 * - `stream()` returns a readable byte stream, read in chunks of up to 64 KiB.
 * - `Symbol.toStringTag` is an accessor on the prototype rather than a data property.
 */
import { wallClockNow } from "./internal/wall-clock.js";
import { TextDecoder, TextEncoder } from "./encoding.js";
import { TextDecoderStream } from "./encoding-streams.js";
import { toDOMString, toUSVString } from "./internal/utf8.js";
import { collectIterable, isObject, iteratorMethod } from "./internal/webidl.js";
import { ReadableByteStreamController, ReadableStream } from "./streams/readable.js";
import type { UnderlyingByteSource } from "./streams/readable.js";

/** One part of a blob's contents: the WebIDL union `(BufferSource or Blob or USVString)`. */
export type BlobPart = ArrayBufferView | ArrayBuffer | Blob | string;

/** How string parts' line endings are treated. */
export type EndingType = "transparent" | "native";

/** Options for `new Blob()`. */
export interface BlobPropertyBag {
  type?: string;
  endings?: EndingType;
}

/** Options for `new File()`. */
export interface FilePropertyBag extends BlobPropertyBag {
  lastModified?: number;
}

/** The chunk size `stream()` reads with. */
const STREAM_CHUNK_SIZE = 65536;

/**
 * Normalise a `type` option: empty unless every character is printable ASCII, then lowercased.
 *
 * @param type - The type as given.
 * @returns The normalised type.
 */
function normalizeType(type: string): string {
  for (let i = 0; i < type.length; i++) {
    const code = type.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return "";
    }
  }
  return type.toLowerCase();
}

/**
 * Convert line endings to `"\n"` (the spec's "convert line endings to native").
 *
 * @param text - The string.
 * @returns The converted string.
 */
function convertLineEndingsToNative(text: string): string {
  let result = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0d) {
      result += text.slice(start, i) + "\n";
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
        i++;
      }
      start = i + 1;
    }
  }
  return result + text.slice(start);
}

/**
 * Convert the `endings` option as WebIDL would.
 *
 * @param endings - The option.
 * @returns Whether to convert to native line endings.
 */
function nativeEndings(endings: EndingType | undefined): boolean {
  if (endings === undefined) {
    return false;
  }
  const value = toDOMString(endings);
  if (value === "native") {
    return true;
  }
  if (value === "transparent") {
    return false;
  }
  throw new TypeError(`'${value}' is not a valid value for endings`);
}

/** One blob part after argument conversion: a string, or bytes (copied or a blob's own). */
class ConvertedPart {
  readonly text: string | null;
  readonly bytes: Uint8Array | null;

  constructor(text: string | null, bytes: Uint8Array | null) {
    this.text = text;
    this.bytes = bytes;
  }
}

/**
 * Convert one item of `blobParts` to the `BlobPart` union as WebIDL would: blobs keep their bytes,
 * buffers and views are copied (detached ones are empty), and anything else is converted to a
 * scalar value string.
 *
 * @param part - The item.
 * @returns The converted part.
 * @throws TypeError for a symbol.
 */
function convertBlobPart(part: unknown): ConvertedPart {
  if (typeof part === "string") {
    return new ConvertedPart(toUSVString(part), null);
  }
  if (part instanceof Blob) {
    return new ConvertedPart(null, part._bytes);
  }
  if (part instanceof ArrayBuffer) {
    return new ConvertedPart(
      null,
      part.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(part.slice(0)),
    );
  }
  if (ArrayBuffer.isView(part)) {
    const view =
      part.byteLength === 0
        ? new Uint8Array(0)
        : new Uint8Array(part.buffer, part.byteOffset, part.byteLength).slice();
    return new ConvertedPart(null, view);
  }
  return new ConvertedPart(toUSVString(part), null);
}

/**
 * Convert the `blobParts` argument as WebIDL's `sequence<BlobPart>` (before the options are read):
 * any object with an `@@iterator` method is iterated, and each item is converted as soon as it is
 * produced, so getters and conversions run in order until one throws.
 *
 * @param parts - The argument.
 * @returns The converted parts.
 * @throws TypeError if `parts` is not an iterable object, the iterator misbehaves, or an item
 *   can't be converted.
 */
function convertBlobParts(parts: unknown): ConvertedPart[] {
  const method = isObject(parts) ? iteratorMethod(parts) : undefined;
  if (method === undefined) {
    throw new TypeError("blobParts must be an iterable object");
  }
  return collectIterable(method, convertBlobPart);
}

/**
 * The spec's "process blob parts": concatenate every part's bytes.
 *
 * @param parts - The converted parts.
 * @param native - Whether string parts get native line endings.
 * @returns The bytes.
 */
function processBlobParts(parts: ConvertedPart[], native: boolean): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let encoder: TextEncoder | null = null;
  for (const part of parts) {
    let bytes: Uint8Array;
    if (part.text !== null) {
      if (encoder === null) {
        encoder = new TextEncoder();
      }
      bytes = encoder.encode(native ? convertLineEndingsToNative(part.text) : part.text);
    } else {
      bytes = part.bytes as Uint8Array;
    }
    chunks.push(bytes);
    total += bytes.byteLength;
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * WebIDL `[Clamp] long long` conversion: NaN becomes 0, and values round half to even.
 *
 * @param value - The value.
 * @returns The integer.
 */
function clampLongLong(value: number): number {
  const number = Number(value);
  if (Number.isNaN(number)) {
    return 0;
  }
  const clamped = Math.min(Math.max(number, -Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  const floor = Math.floor(clamped);
  const fraction = clamped - floor;
  let rounded = floor;
  if (fraction > 0.5 || (fraction === 0.5 && floor % 2 !== 0)) {
    rounded = floor + 1;
  }
  return rounded === 0 ? 0 : rounded;
}

/**
 * Convert a `slice()` position: negative values count from the end; the result is clamped.
 *
 * @param value - The position as given.
 * @param size - The blob's size.
 * @param fallback - The position when `value` is undefined.
 * @returns The absolute position.
 */
function relativePosition(value: number | undefined, size: number, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const position = clampLongLong(value);
  if (position < 0) {
    return Math.max(size + position, 0);
  }
  return Math.min(position, size);
}

/** A `BlobPropertyBag` after WebIDL conversion. */
class ConvertedBlobPropertyBag {
  readonly native: boolean;
  readonly type: string;

  constructor(native: boolean, type: string) {
    this.native = native;
    this.type = type;
  }
}

/**
 * Read a `BlobPropertyBag` as WebIDL would: reject non-objects, then read `endings`, then `type`.
 *
 * @param options - The options, if any.
 * @returns The converted options.
 */
function convertBlobPropertyBag(options: BlobPropertyBag | undefined): ConvertedBlobPropertyBag {
  if (options === undefined || options === null) {
    return new ConvertedBlobPropertyBag(false, "");
  }
  if (typeof options !== "object" && typeof options !== "function") {
    throw new TypeError("options must be an object");
  }
  const native = nativeEndings(options.endings);
  const type: unknown = options.type;
  return new ConvertedBlobPropertyBag(native, type === undefined ? "" : toDOMString(type));
}

/** Immutable raw data. */
export class Blob {
  /** @internal The blob's bytes. Never modified. */
  _bytes: Uint8Array;
  /** Written once, by the constructor or by `File`'s constructor right after it. */
  private typeValue: string;

  /**
   * Create a blob.
   *
   * @param blobParts - The contents, concatenated: any iterable of strings, buffers, views and
   *   blobs.
   * @param options - `type` and `endings`.
   * @throws TypeError if `blobParts` is not iterable, or `options` is invalid.
   */
  // Default values keep `Blob.length` at 0, as WebIDL gives for optional arguments.
  constructor(
    blobParts: Iterable<BlobPart> | undefined = undefined,
    options: BlobPropertyBag | undefined = undefined,
  ) {
    const parts = blobParts === undefined ? [] : convertBlobParts(blobParts);
    const bag = convertBlobPropertyBag(options);
    this._bytes = processBlobParts(parts, bag.native);
    this.typeValue = normalizeType(bag.type);
  }

  /** The size in bytes. */
  get size(): number {
    return this._bytes.byteLength;
  }

  /** The MIME type, lowercased, or `""`. */
  get type(): string {
    return this.typeValue;
  }

  /** `"Blob"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "Blob";
  }

  /**
   * A new blob holding a range of this one's bytes.
   *
   * @param start - Start position; negative counts from the end.
   * @param end - End position (exclusive); negative counts from the end.
   * @param contentType - The new blob's type.
   * @returns The slice.
   */
  slice(start?: number, end?: number, contentType?: string): Blob {
    const size = this.size;
    const relativeStart = relativePosition(start, size, 0);
    const relativeEnd = relativePosition(end, size, size);
    const span = Math.max(relativeEnd - relativeStart, 0);
    const result = new Blob([], { type: contentType === undefined ? "" : String(contentType) });
    result._bytes = this._bytes.subarray(relativeStart, relativeStart + span);
    return result;
  }

  /**
   * A readable byte stream of the contents.
   *
   * @returns The stream.
   */
  stream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(new BlobByteSource(this._bytes));
  }

  /**
   * A stream of the contents decoded as UTF-8 (whatever the blob's `type` says).
   *
   * @returns The text stream.
   */
  textStream(): ReadableStream<string> {
    const decoder = new TextDecoderStream();
    return this.stream().pipeThrough<string>(decoder);
  }

  /**
   * The contents decoded as UTF-8.
   *
   * @returns The text.
   */
  text(): Promise<string> {
    return Promise.resolve(new TextDecoder().decode(this._bytes));
  }

  /**
   * A copy of the contents.
   *
   * @returns The bytes, in a new `ArrayBuffer`.
   */
  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(this._bytes.slice().buffer);
  }

  /**
   * A copy of the contents.
   *
   * @returns The bytes, in a new `Uint8Array`.
   */
  bytes(): Promise<Uint8Array> {
    return Promise.resolve(this._bytes.slice());
  }
}

/** Feeds a blob's bytes into a readable byte stream, one chunk per pull. */
class BlobByteSource implements UnderlyingByteSource {
  readonly type = "bytes" as const;
  private readonly bytes: Uint8Array;
  private offset: number = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  /**
   * Enqueue the next chunk, or close at the end.
   *
   * @param controller - The stream's controller.
   */
  pull(controller: ReadableByteStreamController): void {
    if (this.offset >= this.bytes.byteLength) {
      controller.close();
      const request = controller.byobRequest;
      if (request !== null) {
        request.respond(0);
      }
      return;
    }
    const end = Math.min(this.offset + STREAM_CHUNK_SIZE, this.bytes.byteLength);
    // Copy, since enqueueing may transfer the chunk's buffer.
    controller.enqueue(this.bytes.slice(this.offset, end));
    this.offset = end;
  }
}

/**
 * WebIDL `long long` conversion, simplified to truncation (NaN becomes 0).
 *
 * @param value - The value.
 * @returns The integer.
 */
function toLongLong(value: number): number {
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number)) {
    return 0;
  }
  return number === 0 ? 0 : number;
}

/** A named blob with a modification time. */
export class File extends Blob {
  private readonly nameValue: string;
  private readonly lastModifiedValue: number;

  /**
   * Create a file. The arguments are converted in order (`fileBits`, `fileName`, then the options'
   * `endings`, `type` and `lastModified`) before anything else happens.
   *
   * @param fileBits - The contents, concatenated: any iterable of strings, buffers, views and
   *   blobs.
   * @param fileName - The file name.
   * @param options - `type`, `endings` and `lastModified` (default: now, from the wall clock).
   * @throws TypeError if `fileBits` or `fileName` is missing, `fileBits` is not iterable, or
   *   `options` is invalid.
   */
  // The default value keeps `File.length` at 2, as WebIDL gives for an optional argument.
  constructor(
    fileBits: Iterable<BlobPart>,
    fileName: string,
    options: FilePropertyBag | undefined = undefined,
  ) {
    if (fileBits === undefined || fileName === undefined) {
      throw new TypeError("File requires fileBits and fileName");
    }
    const parts = convertBlobParts(fileBits);
    const name = toUSVString(fileName);
    const bag = convertBlobPropertyBag(options);
    const lastModified =
      options === undefined || options === null ? undefined : options.lastModified;
    const modified =
      lastModified === undefined ? Math.trunc(wallClockNow()) : toLongLong(lastModified);

    super();
    this._bytes = processBlobParts(parts, bag.native);
    this["typeValue"] = normalizeType(bag.type);
    this.nameValue = name;
    this.lastModifiedValue = modified;
  }

  /** `"File"`, for `Object.prototype.toString`. */
  override get [Symbol.toStringTag](): string {
    return "File";
  }

  /** The file name. */
  get name(): string {
    return this.nameValue;
  }

  /** Last modification time, in milliseconds since the Unix epoch. */
  get lastModified(): number {
    return this.lastModifiedValue;
  }
}
