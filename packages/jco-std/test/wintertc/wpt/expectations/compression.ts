// WPT expectations for compression.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "compression-bad-chunks.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip); engine: QuickJS in componentize-qjs has no WebAssembly, so /common/sab.js cannot create a SharedArrayBuffer and the SharedArrayBuffer cases throw",
    expectedFailures: [
      "chunk of type SharedArrayBuffer should error the stream for deflate",
      "chunk of type shared Uint8Array should error the stream for deflate",
      "chunk of type SharedArrayBuffer should error the stream for deflate-raw",
      "chunk of type shared Uint8Array should error the stream for deflate-raw",
      "chunk of type SharedArrayBuffer should error the stream for gzip",
      "chunk of type shared Uint8Array should error the stream for gzip",
      "chunk of type undefined should error the stream for brotli",
      "chunk of type null should error the stream for brotli",
      "chunk of type numeric should error the stream for brotli",
      "chunk of type object, not BufferSource should error the stream for brotli",
      "chunk of type array should error the stream for brotli",
      "chunk of type SharedArrayBuffer should error the stream for brotli",
      "chunk of type shared Uint8Array should error the stream for brotli",
    ],
  },
  "compression-constructor-error.any.js": {},
  "compression-including-empty-chunk.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: [
      "the result of compressing [,Hello,Hello] with brotli should be 'HelloHello'",
      "the result of compressing [Hello,,Hello] with brotli should be 'HelloHello'",
      "the result of compressing [Hello,Hello,] with brotli should be 'HelloHello'",
    ],
  },
  "compression-large-flush-output.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: ["brotli compression with large flush output"],
  },
  "compression-multiple-chunks.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: [
      "compressing 2 chunks with brotli should work",
      "compressing 3 chunks with brotli should work",
      "compressing 4 chunks with brotli should work",
      "compressing 5 chunks with brotli should work",
      "compressing 6 chunks with brotli should work",
      "compressing 7 chunks with brotli should work",
      "compressing 8 chunks with brotli should work",
      "compressing 9 chunks with brotli should work",
      "compressing 10 chunks with brotli should work",
      "compressing 11 chunks with brotli should work",
      "compressing 12 chunks with brotli should work",
      "compressing 13 chunks with brotli should work",
      "compressing 14 chunks with brotli should work",
      "compressing 15 chunks with brotli should work",
      "compressing 16 chunks with brotli should work",
    ],
  },
  "compression-output-length.any.js": {
    comment:
      "Fetches its input from the WPT server, which the runner doesn't serve; and brotli is not supported",
    expectedFailures: [
      "the length of deflate data should be shorter than that of the original data",
      "the length of deflate-raw data should be shorter than that of the original data",
      "the length of gzip data should be shorter than that of the original data",
      "the length of brotli data should be shorter than that of the original data",
    ],
  },
  "compression-stream.any.js": {
    comment:
      "Fetches its input from the WPT server, which the runner doesn't serve; and brotli is not supported",
    expectedFailures: [
      "deflate small amount data should be reinflated back to its origin",
      "deflate large amount data should be reinflated back to its origin",
      "deflate-raw small amount data should be reinflated back to its origin",
      "deflate-raw large amount data should be reinflated back to its origin",
      "gzip small amount data should be reinflated back to its origin",
      "gzip large amount data should be reinflated back to its origin",
      "brotli empty data should be reinflated back to its origin",
      "brotli small amount data should be reinflated back to its origin",
      "brotli large amount data should be reinflated back to its origin",
    ],
  },
  "compression-with-detach.any.js": {},
  "decompression-bad-chunks.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip); engine: QuickJS in componentize-qjs has no WebAssembly, so /common/sab.js cannot create a SharedArrayBuffer and the SharedArrayBuffer cases throw",
    expectedFailures: [
      "chunk of type SharedArrayBuffer should error the stream for deflate",
      "chunk of type shared Uint8Array should error the stream for deflate",
      "chunk of type SharedArrayBuffer should error the stream for deflate-raw",
      "chunk of type shared Uint8Array should error the stream for deflate-raw",
      "chunk of type SharedArrayBuffer should error the stream for gzip",
      "chunk of type shared Uint8Array should error the stream for gzip",
      "chunk of type undefined should error the stream for brotli",
      "chunk of type null should error the stream for brotli",
      "chunk of type numeric should error the stream for brotli",
      "chunk of type object, not BufferSource should error the stream for brotli",
      "chunk of type array should error the stream for brotli",
      "chunk of type SharedArrayBuffer should error the stream for brotli",
      "chunk of type shared Uint8Array should error the stream for brotli",
      "chunk of type invalid deflate bytes should error the stream for brotli",
      "chunk of type invalid gzip bytes should error the stream for brotli",
    ],
  },
  "decompression-brotli-large-window.tentative.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: ["DecompressionStream should support brotli large window"],
  },
  "decompression-buffersource.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: [
      "chunk of type ArrayBuffer should work for brotli",
      "chunk of type Int8Array should work for brotli",
      "chunk of type Uint8Array should work for brotli",
      "chunk of type Uint8ClampedArray should work for brotli",
      "chunk of type Int16Array should work for brotli",
      "chunk of type Uint16Array should work for brotli",
      "chunk of type Int32Array should work for brotli",
      "chunk of type Uint32Array should work for brotli",
      "chunk of type Float16Array should work for brotli",
      "chunk of type Float32Array should work for brotli",
      "chunk of type Float64Array should work for brotli",
      "chunk of type DataView should work for brotli",
    ],
  },
  "decompression-constructor-error.any.js": {},
  "decompression-correct-input.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: ["decompressing brotli input should work"],
  },
  "decompression-corrupt-input.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: [
      "the unchanged input for 'brotli' should decompress successfully",
      "truncating the input for 'brotli' should give an error",
      "trailing junk for 'brotli' should give an error",
    ],
  },
  "decompression-empty-input.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: ["decompressing brotli empty input should work"],
  },
  "decompression-extra-input.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: ["decompressing brotli input with extra pad should still give the output"],
  },
  "decompression-split-chunk.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: [
      "decompressing splitted chunk into pieces of size 1 should work in brotli",
      "decompressing splitted chunk into pieces of size 2 should work in brotli",
      "decompressing splitted chunk into pieces of size 3 should work in brotli",
      "decompressing splitted chunk into pieces of size 4 should work in brotli",
      "decompressing splitted chunk into pieces of size 5 should work in brotli",
      "decompressing splitted chunk into pieces of size 6 should work in brotli",
      "decompressing splitted chunk into pieces of size 7 should work in brotli",
      "decompressing splitted chunk into pieces of size 8 should work in brotli",
      "decompressing splitted chunk into pieces of size 9 should work in brotli",
      "decompressing splitted chunk into pieces of size 10 should work in brotli",
      "decompressing splitted chunk into pieces of size 11 should work in brotli",
      "decompressing splitted chunk into pieces of size 12 should work in brotli",
      "decompressing splitted chunk into pieces of size 13 should work in brotli",
      "decompressing splitted chunk into pieces of size 14 should work in brotli",
      "decompressing splitted chunk into pieces of size 15 should work in brotli",
    ],
  },
  "decompression-uint8array-output.any.js": {
    comment:
      "The brotli format is not supported (the compression component implements deflate, deflate-raw and gzip)",
    expectedFailures: ["decompressing brotli output should give Uint8Array chunks"],
  },
  "decompression-with-detach.any.js": {},
  "idlharness.https.any.js": {},
} satisfies AreaExpectations;
