// WPT expectations for html/webappapis/microtask-queuing.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "queue-microtask-exceptions.any.js": {
    comment:
      "exceptions are reported to errorTarget(), not to a global `error` event (no globalThis)",
    expectedFailures: ["It rethrows exceptions"],
  },
  "queue-microtask.any.js": {},
} satisfies AreaExpectations;
