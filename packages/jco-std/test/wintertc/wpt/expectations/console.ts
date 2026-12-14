// WPT expectations for console.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "console-is-a-namespace.any.js": {},
  "console-label-conversion.any.js": {},
  "console-log-large-array.any.js": {},
  "console-log-symbol.any.js": {},
  "console-namespace-object-class-string.any.js": {},
  "console-tests-historical.any.js": {},
  "idlharness.any.js": {
    comment:
      "runner: the IDL files are loaded through fetch(), which needs Response, not implemented yet",
    expectedFailures: ["idl_test setup"],
  },
} satisfies AreaExpectations;
