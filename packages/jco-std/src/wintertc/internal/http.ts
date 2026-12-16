/**
 * Conversions between `wasi:http/types@0.3.0` and the Fetch classes, used by `fetch` (through
 * `./http-client.ts`): header fields, method variants, error codes, and bodies in both directions.
 *
 * Bodies are streamed both ways: `ReadableStream` bodies are copied chunk by chunk into a
 * `stream<u8>`, and `stream<u8>` bodies are read into a `ReadableStream` as the consumer pulls.
 * Header values are byte strings, as in `Headers`. Trailers are neither sent nor exposed.
 */
import { Fields } from "wasi:http/types@0.3.0";
import type { ErrorCode, Method, Trailers } from "wasi:http/types@0.3.0";

import { ReadableStream } from "../streams/readable.js";
import type {
  ReadableStreamDefaultController,
  ReadableStreamDefaultReader,
  UnderlyingDefaultSource,
} from "../streams/readable.js";
import { bytesToByteString, byteStringToBytes } from "./utf8.js";
import { createFuture, dropFuture, readByteStream, readFuture, toByteStream } from "./wit.js";
import type { ByteStreamReader, OwnFuture, WitFuture } from "./wit.js";

/** The value of the trailers future: no trailers, or how the body failed. */
export type TrailersResult =
  | { tag: "ok"; val: Trailers | undefined }
  | { tag: "err"; val: ErrorCode };

/** The value of the futures that report whether a body was transmitted or processed. */
export type TransmitResult = { tag: "ok"; val: undefined } | { tag: "err"; val: ErrorCode };

/** Methods that `wasi:http/types` has a case for (the rest use `other`). */
const KNOWN_METHODS: string[] = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "CONNECT",
  "OPTIONS",
  "TRACE",
  "PATCH",
];

/**
 * Render a `wasi:http` `error-code` for an error message.
 *
 * @param code - The error code.
 * @returns For example `connection-refused` or `internal-error: boom`.
 */
export function describeErrorCode(code: ErrorCode): string {
  const val: unknown = "val" in code ? code.val : undefined;
  if (val === undefined || val === null) {
    return code.tag;
  }
  if (typeof val === "string") {
    return `${code.tag}: ${val}`;
  }
  if (typeof val !== "object") {
    return `${code.tag}: ${String(val)}`;
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(val)) {
    if (value !== undefined && value !== null) {
      parts.push(`${key}=${String(value)}`);
    }
  }
  return parts.length === 0 ? code.tag : `${code.tag} (${parts.join(", ")})`;
}

/**
 * Turn a value thrown by a `wasi:http` call into an `Error`, naming the `error-code` payload when
 * there is one.
 *
 * @param e - The thrown value, as an `Error`.
 * @param what - The operation, for the message.
 * @returns The error.
 */
export function httpError(e: Error, what: string): Error {
  const payload: unknown = Reflect.get(e, "payload");
  if (typeof payload === "object" && payload !== null && "tag" in payload) {
    const code = payload as ErrorCode;
    if (typeof code.tag === "string") {
      return new Error(`${what} failed: ${describeErrorCode(code)}`, { cause: e });
    }
  }
  return e;
}

/**
 * Normalise a caught value to an `Error`.
 *
 * @param e - The caught value.
 * @returns The value if it's an `Error`, else an `Error` describing it.
 */
export function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/**
 * Create a `future<result<option<trailers>, error-code>>`.
 *
 * @returns The future.
 */
function createTrailersFuture(): OwnFuture<TrailersResult> {
  return createFuture<TrailersResult>(
    (name) => name.startsWith("RESULT_OPTION_") && name.endsWith("ERROR_CODE"),
    "future<result<option<trailers>, error-code>>",
  );
}

/**
 * Create a `future<result<_, wasi:http/types.error-code>>`.
 *
 * @returns The future.
 */
function createTransmitFuture(): OwnFuture<TransmitResult> {
  return createFuture<TransmitResult>(
    (name) => name.startsWith("RESULT_VOID_WASI_HTTP_TYPES_") && name.endsWith("ERROR_CODE"),
    "future<result<_, wasi:http/types.error-code>>",
  );
}

/**
 * Build `wasi:http` fields from header pairs; values are byte strings.
 *
 * @param headers - Name-value pairs.
 * @returns The fields.
 * @throws `Error` naming the `header-error` if the host rejects a header.
 */
export function toFields(headers: string[][]): Fields {
  const entries: [string, Uint8Array][] = [];
  for (const pair of headers) {
    const name = pair[0];
    const value = pair[1];
    if (name === undefined || value === undefined) {
      continue;
    }
    entries.push([name, byteStringToBytes(value)]);
  }
  try {
    return Fields.fromList(entries);
  } catch (e) {
    throw httpError(toError(e), "building HTTP headers");
  }
}

/**
 * Header pairs from `wasi:http` fields.
 *
 * @param fields - The fields.
 * @returns Name-value pairs, with values as byte strings.
 */
export function fromFields(fields: Fields): string[][] {
  const pairs: string[][] = [];
  for (const [name, value] of fields.copyAll()) {
    pairs.push([name, bytesToByteString(value)]);
  }
  return pairs;
}

/**
 * The `method` variant for a method name.
 *
 * @param method - The normalized method.
 * @returns The variant.
 */
export function toMethod(method: string): Method {
  if (KNOWN_METHODS.indexOf(method) >= 0) {
    return { tag: method.toLowerCase() } as Method;
  }
  return { tag: "other", val: method };
}

/** Swallow a rejection that nobody can observe. */
function ignore(): void {}

/**
 * Copies a `ReadableStream` into a `stream<u8>` for the host, and settles the trailers future that
 * reports how the body ended.
 */
class OutgoingBodyCopy {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly body: OutgoingBody;

  /**
   * @param reader - Reads the source body.
   * @param body - The body being sent.
   */
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>, body: OutgoingBody) {
    this.reader = reader;
    this.body = body;
  }

  /**
   * The chunks, read as the host takes them.
   *
   * @returns The chunks.
   */
  async *chunks(): AsyncGenerator<Uint8Array, void, undefined> {
    let failure: Error | null = null;
    try {
      for (;;) {
        const result = await this.reader.read();
        if (result.done || this.body.aborted !== null) {
          break;
        }
        // Body chunks must be `Uint8Array`s; anything else (an `ArrayBuffer`, another view, a
        // string) fails the body, which the catch below reports to the host.
        const chunk: unknown = result.value;
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError("Body stream chunks must be Uint8Array");
        }
        if (chunk.length > 0) {
          yield chunk;
        }
      }
    } catch (e) {
      failure = toError(e);
      this.reader.cancel(failure).catch(ignore);
    } finally {
      failure = failure ?? this.body.aborted;
      this.body.finish(
        failure === null
          ? { tag: "ok", val: undefined }
          : { tag: "err", val: { tag: "internal-error", val: failure.message } },
      );
    }
  }
}

/**
 * A body sent to the host: a `stream<u8>` fed from a `ReadableStream`, and the trailers future
 * that reports how the body ended.
 */
export class OutgoingBody {
  /** The `stream<u8>` argument, or `undefined` for no body. */
  readonly contents: AsyncIterable<number> | undefined;
  /** The trailers future argument. */
  readonly trailers: WitFuture<TrailersResult>;
  /** Why copying stopped early, or `null`. */
  aborted: Error | null = null;
  private readonly ownTrailers: OwnFuture<TrailersResult>;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  /**
   * @param source - The body, or `null` for none.
   */
  constructor(source: ReadableStream<Uint8Array> | null) {
    this.ownTrailers = createTrailersFuture();
    this.trailers = this.ownTrailers.future;
    if (source === null) {
      this.contents = undefined;
      this.finish({ tag: "ok", val: undefined });
    } else {
      const reader = source.getReader();
      this.reader = reader;
      this.contents = toByteStream(new OutgoingBodyCopy(reader, this).chunks());
    }
  }

  /**
   * Stop copying the body, for example because the request was aborted.
   *
   * @param reason - Why.
   */
  abort(reason: Error): void {
    if (this.aborted !== null) {
      return;
    }
    this.aborted = reason;
    if (this.reader !== null) {
      this.reader.cancel(reason).catch(ignore);
    }
  }

  /**
   * Settle the trailers future, which tells the host whether the body ended cleanly.
   *
   * @param result - No trailers, or the error.
   */
  finish(result: TrailersResult): void {
    this.ownTrailers.settle(result);
  }
}

/**
 * A `ReadableStream` source over a body received from the host, which also reports back through
 * the `res` future passed to `consume-body` whether the body was read to the end.
 */
class IncomingBodySource implements UnderlyingDefaultSource<Uint8Array> {
  private readonly stream: ByteStreamReader;
  private readonly trailers: WitFuture<TrailersResult>;
  private readonly done: OwnFuture<TransmitResult>;
  private finished: boolean = false;

  /**
   * @param stream - The body's bytes.
   * @param trailers - Settles when the body ends, with trailers or an error.
   * @param done - The future passed to `consume-body`.
   */
  constructor(
    stream: ByteStreamReader,
    trailers: WitFuture<TrailersResult>,
    done: OwnFuture<TransmitResult>,
  ) {
    this.stream = stream;
    this.trailers = trailers;
    this.done = done;
  }

  /**
   * Read the next chunk into the stream; at the end, check the trailers future for an error.
   *
   * @param controller - The stream's controller.
   */
  async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    if (this.finished) {
      return;
    }
    let chunk: Uint8Array | null = null;
    try {
      while (chunk === null) {
        const next = await this.stream.next();
        if (next.done === true) {
          break;
        }
        if (next.value.length > 0) {
          chunk = next.value;
        }
      }
    } catch (e) {
      this.end({ tag: "err", val: { tag: "internal-error", val: toError(e).message } });
      controller.error(toError(e));
      return;
    }
    if (chunk !== null) {
      controller.enqueue(chunk);
      return;
    }

    // The stream ended; the trailers future says whether it ended cleanly.
    let ending: TrailersResult;
    try {
      ending = await readFuture(this.trailers);
    } catch (e) {
      ending = { tag: "err", val: { tag: "internal-error", val: toError(e).message } };
    }
    this.end({ tag: "ok", val: undefined });
    if (ending.tag === "err") {
      controller.error(new Error(`HTTP body failed: ${describeErrorCode(ending.val)}`));
    } else {
      controller.close();
    }
  }

  /**
   * Stop reading and release the body.
   *
   * @param reason - Why.
   */
  cancel(reason?: unknown): void {
    const message =
      reason === undefined
        ? "body canceled"
        : reason instanceof Error
          ? reason.message
          : String(reason);
    this.end({ tag: "err", val: { tag: "internal-error", val: message } });
  }

  /**
   * Release the handles and report how reading ended, once.
   *
   * @param result - What to report through the `consume-body` future.
   */
  private end(result: TransmitResult): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.stream.release();
    dropFuture(this.trailers);
    this.done.settle(result);
  }
}

/** A resource's `consume-body`, applied to the `res` future. */
export type ConsumeBody = (
  res: WitFuture<TransmitResult>,
) => [AsyncIterable<number>, WitFuture<TrailersResult>];

/**
 * Take the body of a `wasi:http` request or response as a `ReadableStream`.
 *
 * @param consume - The resource's `consume-body`, applied to the `res` future.
 * @returns The body stream.
 */
export function incomingBody(consume: ConsumeBody): ReadableStream<Uint8Array> {
  const done = createTransmitFuture();
  const [stream, trailers] = consume(done.future);
  return new ReadableStream<Uint8Array>(
    new IncomingBodySource(readByteStream(stream), trailers, done),
  );
}

/**
 * Observe a future the host settles but nothing here needs, so its rejection isn't unhandled.
 *
 * @param future - The future.
 */
export function ignoreFuture<T>(future: WitFuture<T>): void {
  readFuture(future).catch(ignore);
}
