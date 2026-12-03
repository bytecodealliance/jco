// WPT expectations for dom/events.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "AddEventListenerOptions-once.any.js": {},
  "AddEventListenerOptions-passive.any.js": {},
  "AddEventListenerOptions-signal.any.js": {},
  "Event-constructors.any.js": {},
  "Event-isTrusted.any.js": {},
  "EventTarget-add-remove-listener.any.js": {},
  "EventTarget-addEventListener.any.js": {},
  "EventTarget-constructible.any.js": {},
  "EventTarget-removeEventListener.any.js": {
    comment: "needs the global object to be an EventTarget; no globalThis registration",
    expectedFailures: ["removing a null event listener should succeed"],
  },
} satisfies AreaExpectations;
