// WPT expectations for fetch/api/response.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "json.any.js": {
    comment: "needs the WPT HTTP server, which the runner does not provide",
    expectedFailures: [
      "Ensure the correct JSON parser is used",
      "Ensure UTF-16 results in an error",
    ],
  },
  "response-blob-realm.any.js": {
    comment: "needs the WPT HTTP server, which the runner does not provide",
    expectedFailures: ["realm of the Uint8Array from Response bytes()"],
  },
  "response-cancel-stream.any.js": {},
  "response-clone.any.js": {
    comment:
      "needs the WPT HTTP server, which the runner does not provide; tee() does not clone chunks for the second branch (streams), so clone() shares chunk buffers",
    expectedFailures: [
      "Cloned responses should provide the same data",
      "Cancelling stream should not affect cloned one",
      "Check response clone use structureClone for teed ReadableStreams (Int8Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Int16Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Int32Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (ArrayBufferchunk)",
      "Check response clone use structureClone for teed ReadableStreams (Uint8Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Uint8ClampedArraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Uint16Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Uint32Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (BigInt64Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (BigUint64Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Float16Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Float32Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (Float64Arraychunk)",
      "Check response clone use structureClone for teed ReadableStreams (DataViewchunk)",
    ],
  },
  "response-consume-empty.any.js": {},
  "response-consume-stream.any.js": {
    comment: "relative URLs: core has no base URL (no environment settings object)",
    expectedFailures: ["Getting a redirect Response stream"],
  },
  "response-error-from-stream.any.js": {},
  "response-error.any.js": {},
  "response-from-stream.any.js": {},
  "response-headers-guard.any.js": {
    comment: "needs the WPT HTTP server, which the runner does not provide",
    expectedFailures: ["Ensure response headers are immutable"],
  },
  "response-init-001.any.js": {},
  "response-init-002.any.js": {},
  "response-init-contenttype.any.js": {},
  "response-static-error.any.js": {},
  "response-static-json.any.js": {},
  "response-static-redirect.any.js": {},
  "response-stream-bad-chunk.any.js": {},
  "response-stream-disturbed-1.any.js": {},
  "response-stream-disturbed-2.any.js": {},
  "response-stream-disturbed-3.any.js": {},
  "response-stream-disturbed-4.any.js": {},
  "response-stream-disturbed-5.any.js": {},
  "response-stream-disturbed-6.any.js": {},
  "response-stream-disturbed-by-pipe.any.js": {},
  "response-stream-with-broken-then.any.js": {},
} satisfies AreaExpectations;
