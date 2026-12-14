/**
 * The hook through which `TextDecoder` decodes encodings other than UTF-8.
 *
 * UTF-8 is decoded in TypeScript. Every other encoding comes from the `jco:wintertc/encoding`
 * component (Firefox's `encoding_rs`), so a component that decodes them imports
 * `jco:wintertc/encoding@0.1.0` and must be composed with `wintertc-encoding.wasm`.
 */
import { decode, free, lookup } from "jco:wintertc/encoding@0.1.0";

/** A stateful decoder for one non-UTF-8 encoding, as created for one `TextDecoder`. */
export abstract class LegacyDecoder {
  /**
   * Decode the next chunk.
   *
   * @param bytes - The bytes of this chunk.
   * @param stream - `true` if more chunks follow; `false` to flush, after which the decoder starts
   *   afresh, including byte order mark handling.
   * @returns The decoded text.
   * @throws `TypeError` on malformed input when the decoder is fatal.
   */
  abstract decode(bytes: Uint8Array, stream: boolean): string;
}

/**
 * Open a decoder for a non-UTF-8 encoding.
 *
 * @param encoding - The encoding's canonical name from the Encoding standard, such as `"Shift_JIS"`.
 * @param fatal - Whether malformed input throws instead of producing U+FFFD.
 * @param ignoreBOM - Whether a leading byte order mark (UTF-16 only) is kept in the output.
 * @returns The decoder.
 * @throws `RangeError` if the component doesn't know `encoding`.
 */
export function openLegacyDecoder(
  encoding: string,
  fatal: boolean,
  ignoreBOM: boolean,
): LegacyDecoder {
  if (lookup(encoding) === "") {
    throw new RangeError(`The encoding "${encoding}" is not supported`);
  }
  return new ComponentDecoder(encoding, fatal, ignoreBOM);
}

/** Frees the state of decoders garbage collected mid-stream; created when first needed. */
let openStreams: FinalizationRegistry<number> | null = null;

/**
 * The registry that frees the component state of decoders garbage collected mid-stream.
 *
 * @returns The registry, or `null` if the engine has no `FinalizationRegistry`.
 */
function streamRegistry(): FinalizationRegistry<number> | null {
  if (openStreams === null && typeof FinalizationRegistry === "function") {
    openStreams = new FinalizationRegistry<number>((handle) => free(handle));
  }
  return openStreams;
}

/**
 * A `LegacyDecoder` over the component's `decode`. The component holds decoder state only while a
 * stream is open (between `stream: true` chunks), under `handle`. If the decoder is dropped with a
 * stream still open, a `FinalizationRegistry` frees that state once it is garbage collected (on
 * engines that have one).
 */
class ComponentDecoder extends LegacyDecoder {
  private readonly encoding: string;
  private readonly fatal: boolean;
  private readonly ignoreBOM: boolean;
  private handle: number = 0;

  constructor(encoding: string, fatal: boolean, ignoreBOM: boolean) {
    super();
    this.encoding = encoding;
    this.fatal = fatal;
    this.ignoreBOM = ignoreBOM;
  }

  /**
   * Decode the next chunk with the component.
   *
   * @param bytes - The bytes of this chunk.
   * @param stream - `true` if more chunks follow.
   * @returns The decoded text.
   * @throws `TypeError` on malformed input when the decoder is fatal.
   */
  decode(bytes: Uint8Array, stream: boolean): string {
    const previous = this.handle;
    const result = decode(this.encoding, this.fatal, this.ignoreBOM, previous, bytes, stream);
    this.handle = result.handle;
    if (previous !== result.handle) {
      const registry = streamRegistry();
      if (previous !== 0) {
        registry?.unregister(this);
      }
      if (result.handle !== 0) {
        registry?.register(this, result.handle, this);
      }
    }
    if (!result.ok) {
      throw new TypeError(
        `The encoded data was not valid for encoding ${this.encoding.toLowerCase()}`,
      );
    }
    return result.text;
  }
}
