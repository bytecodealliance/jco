// WPT expectations for fetch/api/body.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "formdata.any.js": {},
  "mime-type.any.js": {},
  "textstream.any.js": {
    comment: "Body.textStream() is not implemented",
    expectedFailures: [
      "textStream method existence",
      "Response.textStream() basic functionality",
      "Request.textStream() basic functionality",
      "textStream() handles chunked byte stream input",
      "Response.textStream() with null body",
      "Request.textStream() with null body",
      "Response.textStream() with empty body",
      "Response.textStream() ignores Content-Type charset (UTF-16LE)",
      "Request.textStream() ignores Content-Type charset (UTF-16LE)",
      "Response.textStream() ignores invalid Content-Type charset (invalid-charset)",
    ],
  },
} satisfies AreaExpectations;
