import {
  MAX_BLOCKING_WRITE_BYTES,
  type WasiOutputStream,
} from "../../../../../../src/wasi/0.2.x/node/24.x.x/internal/wasi-io.js";

/**
 * Output stream that records each blocking write, and fails a write over the `wasi:io` limit
 * where a host would trap the component.
 */
export function recordingOutput(writes: Uint8Array[] = []): WasiOutputStream & {
  writes: Uint8Array[];
} {
  return {
    writes,
    blockingWriteAndFlush(contents) {
      if (contents.byteLength > MAX_BLOCKING_WRITE_BYTES) {
        throw new Error(`blocking-write-and-flush given ${contents.byteLength} bytes`);
      }
      writes.push(Uint8Array.from(contents));
    },
  };
}

/** `length` deterministic bytes, more than one blocking write can carry when over 4096. */
export function patternBytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index % 251);
}
