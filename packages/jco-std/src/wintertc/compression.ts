/**
 * `CompressionStream` and `DecompressionStream` (Compression Streams standard), over the
 * `jco:wintertc/compression` component.
 *
 * Each stream is a `TransformStream` whose transformer feeds chunks to a compressor or
 * decompressor in Rust (`miniz_oxide`) and enqueues the output. Using this module makes the
 * component import `jco:wintertc/compression@0.1.0`; compose it with `wintertc-compression.wasm`
 * (see the jco book page "WinterTC APIs").
 *
 * The component keeps each stream's state under a handle, released when the stream finishes,
 * errors or is canceled. A stream that is dropped while still open keeps its handle (and its
 * window, about 300 KiB for compression) until it is garbage collected, when a
 * `FinalizationRegistry` releases it (on engines that have one).
 *
 * Spec deviations:
 * - The `brotli` format is not supported (constructing with it throws a `TypeError`): the
 *   component has no Brotli codec.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import {
  compressorCreate,
  decompressorCreate,
  finish,
  free,
  push,
} from "jco:wintertc/compression@0.1.0";
import type { Outcome } from "jco:wintertc/compression@0.1.0";

import { toDOMString } from "./internal/utf8.js";
import type { ReadableStream, Transformer, WritableStream } from "./streams/index.js";
import { TransformStream } from "./streams/index.js";
import type { TransformStreamDefaultController } from "./streams/index.js";
import type { BufferSource } from "./subtle-crypto.js";

/** A format of the Compression Streams standard. */
export type CompressionFormat = "deflate" | "deflate-raw" | "gzip";

/**
 * View a `BufferSource` chunk as bytes.
 *
 * @param chunk - The chunk written to the stream.
 * @returns Its bytes.
 * @throws TypeError if the chunk is not an `ArrayBufferView` or `ArrayBuffer`, or is backed by
 *   shared memory.
 */
function chunkBytes(chunk: BufferSource): Uint8Array {
  const value: unknown = chunk;
  // A BufferSource excludes views on shared memory.
  const shared = typeof SharedArrayBuffer === "function";
  if (value !== null && value !== undefined) {
    if (ArrayBuffer.isView(value) && !(shared && value.buffer instanceof SharedArrayBuffer)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value);
    }
  }
  throw new TypeError("The chunk is not a BufferSource");
}

/** Releases the component streams of transformers garbage collected while open. */
let openStreams: FinalizationRegistry<number> | null = null;

/**
 * The registry that releases the component streams of transformers garbage collected while open.
 *
 * @returns The registry, or `null` if the engine has no `FinalizationRegistry`.
 */
function streamRegistry(): FinalizationRegistry<number> | null {
  if (openStreams === null && typeof FinalizationRegistry === "function") {
    openStreams = new FinalizationRegistry<number>((handle) => free(handle));
  }
  return openStreams;
}

/** Feeds chunks to a component stream and enqueues its output. */
class ComponentTransformer implements Transformer<BufferSource, Uint8Array> {
  private handle: number;

  constructor(handle: number) {
    this.handle = handle;
    streamRegistry()?.register(this, handle, this);
  }

  /** Release the component stream, once. */
  private release(): void {
    if (this.handle !== 0) {
      streamRegistry()?.unregister(this);
      free(this.handle);
    }
    this.handle = 0;
  }

  /**
   * Enqueue a step's output, or release the stream and throw if it failed.
   *
   * @param outcome - The step's outcome.
   * @param controller - The stream's controller.
   */
  private deliver(
    outcome: Outcome,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    // Output decoded before data after the end of the stream is delivered before the error.
    if (outcome.bytes.length > 0) {
      controller.enqueue(outcome.bytes);
    }
    if (!outcome.ok) {
      this.release();
      throw new TypeError(`Decompression failed: ${outcome.error}`);
    }
  }

  /**
   * Compress or decompress one chunk.
   *
   * @param chunk - The input bytes.
   * @param controller - The stream's controller.
   */
  transform(chunk: BufferSource, controller: TransformStreamDefaultController<Uint8Array>): void {
    // A rejected chunk errors the stream without calling `cancel`, so release the handle here.
    let bytes: Uint8Array;
    try {
      bytes = chunkBytes(chunk);
    } catch (e) {
      this.release();
      throw e;
    }
    if (bytes.length === 0) {
      return;
    }
    this.deliver(push(this.handle, bytes), controller);
  }

  /**
   * End the stream, enqueueing the remaining output.
   *
   * @param controller - The stream's controller.
   */
  flush(controller: TransformStreamDefaultController<Uint8Array>): void {
    const outcome = finish(this.handle);
    this.deliver(outcome, controller);
    this.release();
  }

  /** The stream was canceled or aborted: release the component stream. */
  cancel(): void {
    this.release();
  }
}

/**
 * Check a format argument.
 *
 * @param format - The format.
 * @param create - The component's create function.
 * @returns A handle for a new component stream.
 * @throws TypeError for an unsupported format.
 */
function open(format: string, create: (format: string) => number): number {
  // WebIDL enum conversion: convert to a string first, then check the value.
  const name = toDOMString(format);
  const handle = name === "deflate" || name === "deflate-raw" || name === "gzip" ? create(name) : 0;
  if (handle === 0) {
    throw new TypeError(`Unsupported compression format: '${name}'`);
  }
  return handle;
}

/** Compresses a stream of bytes. */
export class CompressionStream {
  private readonly transform: TransformStream<BufferSource, Uint8Array>;

  /**
   * Create a compressing transform stream.
   *
   * @param format - `"deflate"` (ZLIB), `"deflate-raw"` or `"gzip"`.
   * @throws TypeError for an unsupported format.
   */
  constructor(format: CompressionFormat) {
    this.transform = new TransformStream<BufferSource, Uint8Array>(
      new ComponentTransformer(open(format, compressorCreate)),
    );
  }

  /** The compressed output. */
  get readable(): ReadableStream<Uint8Array> {
    return this.transform.readable;
  }

  /** Where to write the bytes to compress. */
  get writable(): WritableStream<BufferSource> {
    return this.transform.writable;
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "CompressionStream";
  }
}

/** Decompresses a stream of bytes. */
export class DecompressionStream {
  private readonly transform: TransformStream<BufferSource, Uint8Array>;

  /**
   * Create a decompressing transform stream. The stream errors with a `TypeError` if the input is
   * corrupt, ends early, or continues after the end of the compressed data.
   *
   * @param format - `"deflate"` (ZLIB), `"deflate-raw"` or `"gzip"`.
   * @throws TypeError for an unsupported format.
   */
  constructor(format: CompressionFormat) {
    this.transform = new TransformStream<BufferSource, Uint8Array>(
      new ComponentTransformer(open(format, decompressorCreate)),
    );
  }

  /** The decompressed output. */
  get readable(): ReadableStream<Uint8Array> {
    return this.transform.readable;
  }

  /** Where to write the compressed bytes. */
  get writable(): WritableStream<BufferSource> {
    return this.transform.writable;
  }

  /** The interface name, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "DecompressionStream";
  }
}
