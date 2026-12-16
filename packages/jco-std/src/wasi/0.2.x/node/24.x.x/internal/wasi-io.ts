/**
 * Helpers for WASI Preview 2 `wasi:io/streams` resources.
 */

/** Most bytes `wasi:io/streams.output-stream.blocking-write-and-flush` accepts in one call. */
export const MAX_BLOCKING_WRITE_BYTES = 4096;

/** The part of a `wasi:io` output stream that the Node shims use. */
export interface WasiOutputStream {
  blockingWriteAndFlush(contents: Uint8Array): void;
  [Symbol.dispose]?(): void;
}

/**
 * Write and flush all of `bytes`, blocking until the stream has accepted them.
 *
 * `blocking-write-and-flush` accepts at most 4096 bytes per call, so larger buffers are
 * written in consecutive pieces of at most that size.
 *
 * @param output - stream to write to
 * @param bytes - bytes to write; an empty buffer writes nothing
 */
export function blockingWriteAllAndFlush(output: WasiOutputStream, bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_BLOCKING_WRITE_BYTES) {
    output.blockingWriteAndFlush(bytes.subarray(offset, offset + MAX_BLOCKING_WRITE_BYTES));
  }
}
