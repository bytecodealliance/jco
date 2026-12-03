// WPT expectations for html/webappapis/timers.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "clearinterval-from-callback.any.js": {},
  "cleartimeout-clearinterval.any.js": {},
  "evil-spec-example.any.js": {
    comment: "string handlers (eval) are not supported",
    expectedFailures: ["[harness status]", "Interaction of setTimeout and WebIDL"],
  },
  "missing-timeout-setinterval.any.js": {},
  "negative-setinterval.any.js": {},
  "negative-settimeout.any.js": {},
  "setinterval-settimeout-clamping.any.js": {},
  "type-long-setinterval.any.js": {},
  "type-long-settimeout.any.js": {},
  "zero-settimeout.any.js": {},
} satisfies AreaExpectations;
