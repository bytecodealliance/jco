/**
 * The Fetch standard's body handling, shared by `Request` and `Response`: extracting a body from
 * an init value, the `Body` mixin's reading methods, `bodyUsed`, and cloning with `tee()`.
 *
 * This module holds the logic; `Request` and `Response` each declare the mixin's members and
 * delegate here, so neither class gains a non-spec base class.
 *
 * Spec deviations:
 * - `json()` resolves to `unknown` where WebIDL says `any` (lib.dom's `Promise<any>`): the parsed
 *   value is whatever `JSON.parse` returns, so callers narrow it before use.
 * - `formData()` rejects for a `multipart/form-data` content type when there is no body at all,
 *   but parses an empty body as an empty form (the spec leaves multipart parsing to RFC 7578; this
 *   matches WPT).
 * - `Content-Length` isn't derived here; a body's known length is passed to the host port instead.
 *
 * Body streams are readable byte streams created through the Streams module's internal
 * `createReadableByteStream` (see {@link BodyStreamSource}), and reading uses read requests rather
 * than promises of read results, so neither is affected by changes to `Object.prototype`.
 */
import { Blob } from "./blob.js";
import {
  FormData,
  FormDataEntry,
  appendFormDataEntry,
  formDataEntries,
  generateBoundary,
  parseMultipart,
  serializeMultipart,
} from "./form-data.js";
import type { MultipartBody } from "./form-data.js";
import { Deferred } from "./internal/deferred.js";
import { extractMimeType, serializeMimeType } from "./internal/mime.js";
import { concatBytes, toUSVString, utf8Decode, utf8Encode } from "./internal/utf8.js";
import {
  ReadableByteStreamController,
  CallbackReadRequest,
  ReadableStream,
  ReadableStreamDefaultReader,
  acquireReadableStreamDefaultReader,
  createReadableByteStream,
  readableStreamDefaultReaderRead,
  isReadableStreamLocked,
} from "./streams/readable.js";
import {
  URLSearchParams,
  parseFormUrlencodedBytes,
  searchParamsList,
  serializeFormUrlencoded,
} from "./url-search-params.js";

/**
 * What `Request` and `Response` accept as a body: the WebIDL union
 * `(ReadableStream or Blob or BufferSource or FormData or URLSearchParams or USVString)`.
 */
export type BodyInit =
  | ReadableStream<Uint8Array>
  | Blob
  | ArrayBufferView
  | ArrayBuffer
  | FormData
  | URLSearchParams
  | string;

/** Recreates a body's stream from its source, for redirects and retries. */
export type BodySourceFactory = () => ReadableStream<Uint8Array>;

/** A body: its stream, a way to recreate it from its source (if it has one), and its length. */
export class InnerBody {
  stream: ReadableStream<Uint8Array>;
  /** `null` when the body came from a stream and can't be read twice. */
  source: BodySourceFactory | null;
  /** Length in bytes, if known. */
  length: number | null;

  constructor(
    stream: ReadableStream<Uint8Array>,
    source: BodySourceFactory | null,
    length: number | null,
  ) {
    this.stream = stream;
    this.source = source;
    this.length = length;
  }
}

/** The result of extracting a body: the body and the `Content-Type` it implies, if any. */
export class ExtractedBody {
  body: InnerBody;
  type: string | null;

  constructor(body: InnerBody, type: string | null) {
    this.body = body;
    this.type = type;
  }
}

// ---------------------------------------------------------------------------
// Streams over known contents
// ---------------------------------------------------------------------------

/**
 * Where a body stream's bytes come from. Body streams are created with the Streams standard's
 * internal algorithms ("set up with byte reading support"), not through a user-visible
 * `UnderlyingSource` and queuing strategy, so changes to `Object.prototype` can't affect them.
 */
export abstract class BodyStreamSource {
  /**
   * Called once, right after the stream is created.
   *
   * @param _controller - The stream's controller.
   */
  start(_controller: ReadableByteStreamController): void {}

  /**
   * Called when the stream wants more bytes.
   *
   * @param _controller - The stream's controller.
   * @returns A promise that settles when the pull is done.
   */
  pull(_controller: ReadableByteStreamController): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Called when the consumer cancels the stream.
   *
   * @param _reason - The cancellation reason (any value).
   * @returns A promise that settles when cleanup is done.
   */
  cancel(_reason: unknown): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Create a readable byte stream over a body source.
 *
 * @param source - The source.
 * @returns The stream.
 */
export function createBodyStream(source: BodyStreamSource): ReadableStream<Uint8Array> {
  let controller: ReadableByteStreamController | null = null;
  const stream = createReadableByteStream(
    (): Promise<void> => Promise.resolve(),
    (): Promise<void> => (controller === null ? Promise.resolve() : source.pull(controller)),
    (reason: unknown): Promise<void> => source.cancel(reason),
  );
  const created = stream._controller;
  if (!(created instanceof ReadableByteStreamController)) {
    throw new TypeError("A byte stream must have a byte stream controller");
  }
  controller = created;
  source.start(created);
  return stream;
}

/** A byte source that enqueues one array and closes. */
class BytesSource extends BodyStreamSource {
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    super();
    this.bytes = bytes;
  }

  /**
   * Enqueue the bytes (a copy, as enqueueing may detach the buffer) and close.
   *
   * @param controller - The stream's controller.
   */
  override start(controller: ReadableByteStreamController): void {
    if (this.bytes.length > 0) {
      controller.enqueue(this.bytes.slice());
    }
    controller.close();
  }
}

/**
 * A byte stream over fixed bytes.
 *
 * @param bytes - The contents; they're copied when read, so the caller may keep them.
 * @returns The stream.
 */
export function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return createBodyStream(new BytesSource(bytes));
}

/** A byte source that reads a multipart body's segments in order, reading files as it goes. */
class MultipartSource extends BodyStreamSource {
  private readonly body: MultipartBody;
  private index: number = 0;

  constructor(body: MultipartBody) {
    super();
    this.body = body;
  }

  /**
   * Enqueue the next non-empty segment, or close after the last one. Empty segments (such as an
   * empty file) are skipped here: a pull that neither enqueues nor closes would leave the pending
   * read waiting forever, since the stream only pulls again when asked to during a pull.
   *
   * @param controller - The stream's controller.
   */
  override async pull(controller: ReadableByteStreamController): Promise<void> {
    while (this.index < this.body.segments.length) {
      const segment = this.body.segments[this.index];
      this.index++;
      if (segment === undefined) {
        continue;
      }

      let bytes = segment.bytes;
      if (bytes === null) {
        const file = segment.file;
        bytes = file === null ? new Uint8Array(0) : new Uint8Array(await file.arrayBuffer());
      }
      if (bytes.length > 0) {
        controller.enqueue(bytes.slice());
        if (this.index >= this.body.segments.length) {
          controller.close();
        }
        return;
      }
    }
    controller.close();
  }
}

/** A byte source that forwards another stream's chunks through a reader. */
class ProxySource extends BodyStreamSource {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    super();
    this.reader = reader;
  }

  /**
   * Forward the next non-empty chunk, or close. Empty chunks are skipped, since a pull that
   * neither enqueues nor closes would leave the pending read waiting forever. Each chunk is
   * copied: enqueueing into a byte stream transfers the chunk's buffer, and the buffer belongs to
   * whoever produced the source stream (and may not be transferable at all).
   *
   * @param controller - The stream's controller.
   */
  override async pull(controller: ReadableByteStreamController): Promise<void> {
    for (;;) {
      const result = await this.reader.read();
      if (result.done || result.value === undefined) {
        controller.close();
        return;
      }

      const chunk: unknown = result.value;
      if (!(chunk instanceof Uint8Array)) {
        // Not a `Uint8Array` (as reading a body requires): error this stream and cancel the
        // source, as a pipe does when its destination errors.
        const error = new TypeError("Body stream chunks must be Uint8Array");
        this.reader.cancel(error).catch(ignore);
        throw error;
      }
      if (chunk.byteLength > 0) {
        controller.enqueue(chunk.slice());
        return;
      }
    }
  }

  /**
   * Cancel the source stream.
   *
   * @param reason - The cancellation reason.
   */
  override async cancel(reason: unknown): Promise<void> {
    await this.reader.cancel(reason);
  }
}

/**
 * Move a body into a new stream that reads from the old one (the spec's "proxy" through an
 * identity transform). The old stream is locked and marked disturbed, so its owner's `bodyUsed`
 * becomes `true`.
 *
 * @param body - The body to take over.
 * @returns A body over the new stream, with the same source and length.
 */
export function proxyBody(body: InnerBody): InnerBody {
  const reader = acquireReadableStreamDefaultReader(body.stream);
  body.stream._disturbed = true;
  return new InnerBody(createBodyStream(new ProxySource(reader)), body.source, body.length);
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/**
 * A body over fixed bytes.
 *
 * @param bytes - The contents.
 * @param type - The implied `Content-Type`, or `null`.
 * @returns The extracted body.
 */
function fixedBody(bytes: Uint8Array, type: string | null): ExtractedBody {
  const source = (): ReadableStream<Uint8Array> => bytesToStream(bytes);
  return new ExtractedBody(new InnerBody(source(), source, bytes.length), type);
}

/**
 * Extract a body from a string (`text/plain;charset=UTF-8`).
 *
 * @param text - The string; it's UTF-8 encoded.
 * @returns The extracted body.
 */
export function extractStringBody(text: string): ExtractedBody {
  return fixedBody(utf8Encode(text), "text/plain;charset=UTF-8");
}

/**
 * Extract a body from bytes (no content type).
 *
 * @param bytes - The bytes; they're copied.
 * @returns The extracted body.
 */
export function extractBytesBody(bytes: Uint8Array): ExtractedBody {
  return fixedBody(bytes.slice(), null);
}

/**
 * Extract a body from a `Blob` (its `type`, if not empty).
 *
 * @param blob - The blob.
 * @returns The extracted body.
 */
export function extractBlobBody(blob: Blob): ExtractedBody {
  const source = (): ReadableStream<Uint8Array> => blob.stream();
  return new ExtractedBody(
    new InnerBody(source(), source, blob.size),
    blob.type === "" ? null : blob.type,
  );
}

/**
 * Extract a body from `URLSearchParams` (`application/x-www-form-urlencoded;charset=UTF-8`).
 *
 * @param params - The parameters.
 * @returns The extracted body.
 */
export function extractSearchParamsBody(params: URLSearchParams): ExtractedBody {
  return fixedBody(
    utf8Encode(serializeFormUrlencoded(searchParamsList(params))),
    "application/x-www-form-urlencoded;charset=UTF-8",
  );
}

/**
 * Extract a body from `FormData` (`multipart/form-data` with a fresh boundary).
 *
 * @param form - The form.
 * @returns The extracted body.
 */
export function extractFormDataBody(form: FormData): ExtractedBody {
  const multipart = serializeMultipart(formDataEntries(form), generateBoundary());
  const source = (): ReadableStream<Uint8Array> => createBodyStream(new MultipartSource(multipart));
  return new ExtractedBody(
    new InnerBody(source(), source, multipart.length),
    "multipart/form-data; boundary=" + multipart.boundary,
  );
}

/**
 * Extract a body from a stream (no content type, unknown length).
 *
 * @param stream - The stream.
 * @returns The extracted body.
 * @throws TypeError if the stream is locked or already read from.
 */
export function extractStreamBody(stream: ReadableStream<Uint8Array>): ExtractedBody {
  if (stream._disturbed || isReadableStreamLocked(stream)) {
    throw new TypeError("The body stream is locked or has been read");
  }
  return new ExtractedBody(new InnerBody(stream, null, null), null);
}

/**
 * The Fetch "extract a body" algorithm for a `BodyInit`. A value that is none of the union's
 * object types converts to a string, as WebIDL's `USVString` member does.
 *
 * @param object - The body init.
 * @returns The extracted body.
 * @throws TypeError for a locked or disturbed stream, or a symbol.
 */
export function extractBody(object: BodyInit): ExtractedBody {
  const value: unknown = object;
  if (typeof value === "string") {
    return extractStringBody(value);
  }
  if (value instanceof ReadableStream) {
    return extractStreamBody(value);
  }
  if (value instanceof Blob) {
    return extractBlobBody(value);
  }
  if (value instanceof FormData) {
    return extractFormDataBody(value);
  }
  if (value instanceof URLSearchParams) {
    return extractSearchParamsBody(value);
  }
  if (value instanceof Uint8Array) {
    return extractBytesBody(value);
  }
  if (value instanceof ArrayBuffer) {
    return extractBytesBody(new Uint8Array(value));
  }
  if (ArrayBuffer.isView(value)) {
    return extractBytesBody(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return extractStringBody(toUSVString(value));
}

// ---------------------------------------------------------------------------
// The Body mixin
// ---------------------------------------------------------------------------

/**
 * Whether a body has been read from or canceled (the mixin's `bodyUsed`).
 *
 * @param body - The body, or `null`.
 * @returns `true` if the stream is disturbed.
 */
export function isBodyUsed(body: InnerBody | null): boolean {
  return body !== null && body.stream._disturbed;
}

/**
 * Whether a body can't be read: it has been read from, or its stream is locked.
 *
 * @param body - The body, or `null`.
 * @returns `true` if unusable.
 */
export function isBodyUnusable(body: InnerBody | null): boolean {
  return body !== null && (body.stream._disturbed || isReadableStreamLocked(body.stream));
}

/** Swallow a rejection that nobody can observe. */
function ignore(): void {}

/**
 * Read a stream to the end through read requests (the Streams "read all bytes" steps), then
 * convert the bytes. Reading doesn't go through promises of read results, so a patched
 * `Object.prototype.then` can't intercept chunks.
 *
 * @param stream - The stream; it's locked to a new reader.
 * @param convert - Turns the bytes into the result; an exception it throws rejects the promise.
 * @returns The converted result.
 * @throws (rejects) TypeError if a chunk isn't a `Uint8Array`; the stream's error if it errors.
 */
function readAllAndConvert<T>(
  stream: ReadableStream<Uint8Array>,
  convert: (bytes: Uint8Array) => T,
): Promise<T> {
  const result = new Deferred<T>();
  const reader = acquireReadableStreamDefaultReader(stream);
  const chunks: Uint8Array[] = [];
  let pumping = false;
  let again = false;
  let request: CallbackReadRequest<Uint8Array> | null = null;

  // Chunks may be delivered synchronously from inside a read, so reads loop here instead of
  // recursing from the chunk steps.
  const pump = (): void => {
    if (pumping) {
      again = true;
      return;
    }
    pumping = true;
    do {
      again = false;
      if (request !== null) {
        readableStreamDefaultReaderRead(reader, request);
      }
    } while (again);
    pumping = false;
  };

  request = new CallbackReadRequest<Uint8Array>(
    (chunk: Uint8Array): void => {
      if (!(chunk instanceof Uint8Array)) {
        const error = new TypeError("Body stream chunks must be Uint8Array");
        reader.cancel(error).catch(ignore);
        result.reject(error);
        return;
      }
      chunks.push(chunk);
      pump();
    },
    (): void => {
      let value: T;
      try {
        value = convert(concatBytes(chunks));
      } catch (e) {
        result.reject(e);
        return;
      }
      result.resolve(value);
    },
    (e: unknown): void => result.reject(e),
  );
  pump();
  return result.promise;
}

/**
 * Read a stream to the end.
 *
 * @param stream - The stream.
 * @returns All of its bytes.
 * @throws (rejects) TypeError if a chunk isn't a `Uint8Array`; the stream's error if it errors.
 */
export function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return readAllAndConvert(stream, (bytes: Uint8Array): Uint8Array => bytes);
}

/**
 * "Consume body": read everything and convert it, or reject if the body is unusable.
 *
 * @param body - The body, or `null` for an empty one.
 * @param convert - Turns the bytes into the result.
 * @returns The converted body.
 * @throws (rejects) TypeError if the body was already read or is locked.
 */
export function consumeBody<T>(
  body: InnerBody | null,
  convert: (bytes: Uint8Array) => T,
): Promise<T> {
  if (body === null) {
    try {
      return Promise.resolve(convert(new Uint8Array(0)));
    } catch (e) {
      return Promise.reject(e);
    }
  }
  if (isBodyUnusable(body)) {
    return Promise.reject(new TypeError("Body has already been read or is locked"));
  }
  return readAllAndConvert(body.stream, convert);
}

/**
 * The mixin's `text()`.
 *
 * @param body - The body.
 * @returns The body decoded as UTF-8 (BOM removed).
 */
export function bodyText(body: InnerBody | null): Promise<string> {
  return consumeBody(body, (bytes: Uint8Array): string => utf8Decode(bytes, true));
}

/**
 * The mixin's `json()`.
 *
 * @param body - The body.
 * @returns The parsed JSON value.
 * @throws (rejects) SyntaxError if the body isn't JSON.
 */
export function bodyJson(body: InnerBody | null): Promise<unknown> {
  return consumeBody(body, (bytes: Uint8Array): unknown => JSON.parse(utf8Decode(bytes, true)));
}

/**
 * The mixin's `arrayBuffer()`.
 *
 * @param body - The body.
 * @returns The bytes in a new `ArrayBuffer`.
 */
export function bodyArrayBuffer(body: InnerBody | null): Promise<ArrayBuffer> {
  return consumeBody(body, (bytes: Uint8Array): ArrayBuffer => {
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return copy.buffer;
  });
}

/**
 * The mixin's `bytes()`.
 *
 * @param body - The body.
 * @returns The bytes.
 */
export function bodyBytes(body: InnerBody | null): Promise<Uint8Array> {
  return consumeBody(body, (bytes: Uint8Array): Uint8Array => bytes);
}

/**
 * The mixin's `blob()`.
 *
 * @param body - The body.
 * @param contentType - The owner's combined `Content-Type` value, or `null`.
 * @returns A `Blob` of the bytes, typed with the extracted MIME type (or `""`).
 */
export function bodyBlob(body: InnerBody | null, contentType: string | null): Promise<Blob> {
  const mime = extractMimeType(contentType);
  return consumeBody(
    body,
    (bytes: Uint8Array): Blob =>
      new Blob([bytes], { type: mime === null ? "" : serializeMimeType(mime) }),
  );
}

/**
 * The mixin's `formData()`, for `multipart/form-data` and `application/x-www-form-urlencoded`.
 *
 * @param body - The body.
 * @param contentType - The owner's combined `Content-Type` value, or `null`.
 * @returns The parsed form.
 * @throws (rejects) TypeError for another content type or a malformed body.
 */
export function bodyFormData(
  body: InnerBody | null,
  contentType: string | null,
): Promise<FormData> {
  // A missing body isn't a multipart body, while an empty one is an empty form (what a form with
  // no entries serializes to); WPT expects both.
  const nullBody = body === null;
  return consumeBody(
    body,
    (bytes: Uint8Array): FormData => parseFormBody(bytes, contentType, nullBody),
  );
}

/**
 * Parse a body as a form, by its content type.
 *
 * @param bytes - The body.
 * @param contentType - The combined `Content-Type` value, or `null`.
 * @param nullBody - Whether there was no body at all, which isn't a valid multipart body.
 * @returns The form.
 * @throws TypeError for another content type or a malformed body.
 */
function parseFormBody(bytes: Uint8Array, contentType: string | null, nullBody: boolean): FormData {
  const mime = extractMimeType(contentType);
  const form = new FormData();

  if (mime !== null && mime.essence === "multipart/form-data") {
    const boundary = mime.parameter("boundary");
    if (boundary === null || boundary === "") {
      throw new TypeError("multipart/form-data body without a boundary");
    }
    if (nullBody) {
      throw new TypeError("Missing multipart/form-data body");
    }
    for (const entry of parseMultipart(bytes, boundary)) {
      appendFormDataEntry(form, entry);
    }
    return form;
  }
  if (mime !== null && mime.essence === "application/x-www-form-urlencoded") {
    for (const pair of parseFormUrlencodedBytes(bytes)) {
      appendFormDataEntry(form, new FormDataEntry(pair.name, pair.value, null));
    }
    return form;
  }
  throw new TypeError(
    "Body's Content-Type is not multipart/form-data or application/x-www-form-urlencoded",
  );
}

/**
 * "Clone a body": tee its stream, keep one branch and return a body over the other.
 *
 * @param body - The body; its stream is replaced by the first branch.
 * @returns A new body over the second branch.
 */
export function cloneBody(body: InnerBody): InnerBody {
  const branches = body.stream.tee();
  const first = branches[0];
  const second = branches[1];
  if (first === undefined || second === undefined) {
    throw new TypeError("tee() did not return two branches");
  }
  body.stream = first;
  return new InnerBody(second, body.source, body.length);
}
