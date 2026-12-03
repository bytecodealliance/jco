/**
 * `TextEncoderStream` and `TextDecoderStream` (Encoding § 7.4, § 7.5).
 *
 * Spec deviations:
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import { TextDecoder, TextEncoder } from "./encoding.js";
import type { AllowSharedBufferSource, TextDecoderOptions } from "./encoding.js";
import { toDOMString } from "./internal/utf8.js";
import type { ReadableStream } from "./streams/readable.js";
import { TransformStream } from "./streams/transform.js";
import type { TransformStreamDefaultController, Transformer } from "./streams/transform.js";
import type { WritableStream } from "./streams/writable.js";

/**
 * U+FFFD REPLACEMENT CHARACTER, UTF-8 encoded.
 *
 * @returns The three bytes.
 */
function replacementCharacterBytes(): Uint8Array {
  return new Uint8Array([0xef, 0xbf, 0xbd]);
}

/** Encodes string chunks to UTF-8, keeping a trailing lead surrogate for the next chunk. */
class TextEncoderTransformer implements Transformer<string, Uint8Array> {
  private readonly encoder: TextEncoder = new TextEncoder();
  private pendingHighSurrogate: string | null = null;

  constructor() {}

  /**
   * The spec's "encode and enqueue a chunk".
   *
   * @param chunk - The string chunk.
   * @param controller - The transform's controller.
   */
  transform(chunk: string, controller: TransformStreamDefaultController<Uint8Array>): void {
    let text = toDOMString(chunk);
    if (this.pendingHighSurrogate !== null) {
      text = this.pendingHighSurrogate + text;
      this.pendingHighSurrogate = null;
    }
    if (text.length > 0) {
      const last = text.charCodeAt(text.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        this.pendingHighSurrogate = text.slice(text.length - 1);
        text = text.slice(0, text.length - 1);
      }
    }
    if (text.length > 0) {
      controller.enqueue(this.encoder.encode(text));
    }
  }

  /**
   * The spec's "encode and flush": a leftover lead surrogate becomes U+FFFD.
   *
   * @param controller - The transform's controller.
   */
  flush(controller: TransformStreamDefaultController<Uint8Array>): void {
    if (this.pendingHighSurrogate !== null) {
      controller.enqueue(replacementCharacterBytes());
    }
  }
}

/** A transform stream that encodes strings as UTF-8. */
export class TextEncoderStream {
  private readonly transformStream: TransformStream<string, Uint8Array>;

  /** Create the stream. */
  constructor() {
    this.transformStream = new TransformStream<string, Uint8Array>(new TextEncoderTransformer());
  }

  /** Always `"utf-8"`. */
  get encoding(): string {
    return "utf-8";
  }

  /** The readable side: UTF-8 bytes. */
  get readable(): ReadableStream<Uint8Array> {
    return this.transformStream.readable;
  }

  /** The writable side: strings. */
  get writable(): WritableStream<string> {
    return this.transformStream.writable;
  }

  /** `"TextEncoderStream"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "TextEncoderStream";
  }
}

/** Decodes byte chunks with a streaming `TextDecoder`. */
class TextDecoderTransformer implements Transformer<AllowSharedBufferSource, string> {
  private readonly decoder: TextDecoder;

  constructor(decoder: TextDecoder) {
    this.decoder = decoder;
  }

  /**
   * The spec's "decode and enqueue a chunk".
   *
   * @param chunk - The bytes.
   * @param controller - The transform's controller.
   */
  transform(
    chunk: AllowSharedBufferSource,
    controller: TransformStreamDefaultController<string>,
  ): void {
    // `decode()` treats `undefined` as "no input"; as a chunk it is not a buffer source.
    const value: unknown = chunk;
    if (value === undefined) {
      throw new TypeError(
        "The chunk is not of type '(ArrayBuffer or SharedArrayBuffer or ArrayBufferView)'",
      );
    }
    const output = this.decoder.decode(chunk, { stream: true });
    if (output !== "") {
      controller.enqueue(output);
    }
  }

  /**
   * The spec's "flush and enqueue".
   *
   * @param controller - The transform's controller.
   */
  flush(controller: TransformStreamDefaultController<string>): void {
    const output = this.decoder.decode();
    if (output !== "") {
      controller.enqueue(output);
    }
  }

  /**
   * The stream was canceled or aborted: end the decoder's stream, so a non-UTF-8 decoder releases
   * the state its component holds between chunks. The output, and any error for incomplete input,
   * are discarded.
   */
  cancel(): void {
    try {
      this.decoder.decode();
    } catch {
      // A fatal decoder rejects incomplete input; its state is released all the same.
    }
  }
}

/** A transform stream that decodes bytes to strings. */
export class TextDecoderStream {
  private readonly decoder: TextDecoder;
  private readonly transformStream: TransformStream<AllowSharedBufferSource, string>;

  /**
   * Create the stream.
   *
   * @param label - An encoding label; defaults to `"utf-8"`.
   * @param options - `fatal` and `ignoreBOM`.
   */
  constructor(label: string = "utf-8", options?: TextDecoderOptions) {
    this.decoder = new TextDecoder(label, options);
    this.transformStream = new TransformStream<AllowSharedBufferSource, string>(
      new TextDecoderTransformer(this.decoder),
    );
  }

  /** The encoding's name, lowercased. */
  get encoding(): string {
    return this.decoder.encoding;
  }

  /** Whether malformed input errors the stream. */
  get fatal(): boolean {
    return this.decoder.fatal;
  }

  /** Whether a leading byte order mark is kept. */
  get ignoreBOM(): boolean {
    return this.decoder.ignoreBOM;
  }

  /** The readable side: strings. */
  get readable(): ReadableStream<string> {
    return this.transformStream.readable;
  }

  /** The writable side: bytes. */
  get writable(): WritableStream<AllowSharedBufferSource> {
    return this.transformStream.writable;
  }

  /** `"TextDecoderStream"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "TextDecoderStream";
  }
}
