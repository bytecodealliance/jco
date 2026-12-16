// WPT expectations for html/webappapis/atob.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "base64.any.js": {
    comment: "test harness: fetch/data-urls/resources/base64.json is not in the WPT subset",
    expectedFailures: ["atob() setup."],
  },
} satisfies AreaExpectations;
