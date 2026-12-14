// WPT expectations for hr-time.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "basic.any.js": {},
  "idlharness.any.js": {
    comment:
      "runner: the IDL files are loaded through fetch(), which needs Response, not implemented yet",
    expectedFailures: ["idl_test setup"],
  },
  "monotonic-clock.any.js": {},
} satisfies AreaExpectations;
