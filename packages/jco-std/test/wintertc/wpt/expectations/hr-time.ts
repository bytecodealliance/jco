// WPT expectations for hr-time.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "basic.any.js": {},
  "idlharness.any.js": {
    comment:
      "runner: idlharness takes a global whose prototype is Object.prototype for a ShadowRealm, where only [Exposed=*] interfaces may exist, so it expects these Window/Worker interfaces to be absent",
    expectedFailures: [
      "Partial interface AudioWorkletGlobalScope: original interface defined",
      "Performance interface: existence and properties of interface object",
      'Performance interface: performance must not have property "now"',
      'Performance interface: performance must not have property "timeOrigin"',
      'Performance interface: performance must not have property "toJSON"',
      'Window interface: self must not have property "performance"',
    ],
  },
  "monotonic-clock.any.js": {},
} satisfies AreaExpectations;
