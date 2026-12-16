/**
 * Helpers for WASI Preview 2 `wasi:io/streams` resources.
 */

/** Most bytes `wasi:io/streams.output-stream.blocking-write-and-flush` accepts in one call. */
export const MAX_BLOCKING_WRITE_BYTES = 4096;

/** The part of a `wasi:io` pollable that the Node shims use. */
export interface WasiPollable {
  block(): void;
  [Symbol.dispose]?(): void;
}

/**
 * The part of a `wasi:io` output stream that the Node shims use.
 *
 * `checkWrite`, `write`, `blockingFlush` and `subscribe` let large writes go out in pieces as big
 * as the host permits, flushed once. They are optional so that streams without them keep
 * working, written 4096 bytes at a time.
 */
export interface WasiOutputStream {
  blockingWriteAndFlush(contents: Uint8Array): void;
  checkWrite?(): bigint;
  write?(contents: Uint8Array): void;
  blockingFlush?(): void;
  subscribe?(): WasiPollable;
  [Symbol.dispose]?(): void;
}

type WasiBatchingOutputStream = Required<
  Pick<WasiOutputStream, "checkWrite" | "write" | "blockingFlush" | "subscribe">
>;

/**
 * Write and flush all of `bytes`, blocking until the stream has accepted them.
 *
 * `blocking-write-and-flush` accepts at most 4096 bytes per call. Buffers up to that size take
 * that single call. Larger buffers are written in pieces of what `check-write` permits and then
 * flushed once, or, on a stream without those methods, in pieces of 4096 bytes.
 *
 * @param output - stream to write to
 * @param bytes - bytes to write; an empty buffer writes nothing
 */
export function blockingWriteAllAndFlush(output: WasiOutputStream, bytes: Uint8Array): void {
  if (bytes.byteLength === 0) {
    return;
  }
  if (bytes.byteLength <= MAX_BLOCKING_WRITE_BYTES) {
    output.blockingWriteAndFlush(bytes);
  } else if (output.checkWrite && output.write && output.blockingFlush && output.subscribe) {
    writeAllAndFlush(output as WasiBatchingOutputStream, bytes);
  } else {
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_BLOCKING_WRITE_BYTES) {
      output.blockingWriteAndFlush(bytes.subarray(offset, offset + MAX_BLOCKING_WRITE_BYTES));
    }
  }
}

/** The `check-write`, `write`, `flush` loop `blocking-write-and-flush` is specified as. */
function writeAllAndFlush(output: WasiBatchingOutputStream, bytes: Uint8Array): void {
  let pollable: WasiPollable | undefined;
  try {
    for (let offset = 0; offset < bytes.byteLength; ) {
      const permit = output.checkWrite();
      if (permit === 0n) {
        (pollable ??= output.subscribe()).block();
        continue;
      }
      const end = Math.min(bytes.byteLength, offset + Number(permit));
      output.write(bytes.subarray(offset, end));
      offset = end;
    }
    output.blockingFlush();
  } finally {
    pollable?.[Symbol.dispose]?.();
  }
}
