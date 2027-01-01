/**
 * The WPT areas run against the WinterTC implementation, and how to work with them.
 *
 * Each area is one directory of the WPT repository plus an expectation file,
 * `expectations/<name>.ts`, that lists every runnable test in it (workerd style):
 *
 * ```ts
 * "event-constructors.any.js": {},                       // all subtests pass
 * "Event-timestamp-cross-realm-getter.any.js": {
 *   comment: "why",
 *   expectedFailures: ["subtest name", "[harness status]"],
 * },
 * "something.any.js": { comment: "not implemented yet", skipAllTests: true },
 * ```
 *
 * When one cause fails many subtests, `expectedFailures` takes a pattern instead of every name:
 *
 * ```ts
 * "importKey.any.js": { comment: "no ECDH", expectedFailures: [/ECDH/] },
 * ```
 *
 * This is as strict as listing the names: every subtest the pattern matches has to fail.
 *
 * The vitest run fails on unexpected failures, on unexpected passes and on tests missing from the
 * expectation file, so the files always describe the current state.
 *
 * Each area runs inside its own componentize-qjs component under wasmtime (`run.ts`,
 * `component/`): the WinterTC exports become globals, and the component runs the area's files one
 * after another in one QuickJS realm, cleaning up between files (`component/isolation.ts`).
 *
 * Setup: `node scripts/fetch-wpt.mjs` downloads the pinned WPT subset into `wpt/.cache/`, and
 * `node scripts/build-wintertc-components.mjs` builds the Rust components. The run also needs
 * wasmtime 51+, `wac`, `wasm-tools` and a jco with the QuickJS backend (`JCO_BIN`, or the
 * workspace's `packages/jco/dist/jco.js`); without them it is skipped with a message.
 *
 * Environment variables for `pnpm run test:wintertc`:
 * - `WINTERTC_REQUIRE_TOOLS=1`: fail (rather than skip) when wasmtime, wac, wasm-tools, jco, the
 *   built components or the WPT subset are missing, or an area's component fails to build. CI sets it.
 * - `WPT_AREAS=encoding,url`: only these areas.
 * - `WPT_FILTER=textdecoder`: only tests whose key contains this text.
 * - `WPT_UPDATE=1`: don't assert; rewrite the expectation files from the results. A test whose
 *   required globals (the area's `requires` that the test mentions by name, or all of them if it
 *   mentions none) are not all installed by the component becomes `skipAllTests` with the comment
 *   "not implemented yet"; the others are run and their failures recorded. `skipAllTests` entries
 *   with any other comment, and existing comments, are kept; new failures get "needs triage".
 *   Patterns are kept while every subtest they match fails; otherwise the failures are listed by
 *   name, to be covered by a narrower pattern.
 *   An update run writes nothing, and fails, if a component fails to build, or if an area that
 *   has running tests would have none left (every test "not implemented yet"); set
 *   `WPT_UPDATE_FORCE=1` as well to accept the latter.
 * - `WPT_REPORT=path.json` (or `-` for stdout): write a JSON summary of pass/fail counts per test.
 * - `WPT_RUN_SKIPPED=1`: also run `skipAllTests` entries (reported, never asserted).
 * - `WPT_JOBS=n`: how many wasmtime processes run at once (default: CPUs - 1).
 * - `WPT_BATCH=n`: run at most n files per component instance (default: a whole shard per
 *   instance; `1` gives every file a fresh instance, which is how to check that the cleanup
 *   between files hides nothing).
 * - `WPT_ADAPTER=path`: install the exports of another module instead of `src/wintertc/index.ts`.
 *
 * Expectation comments say why a test fails; those caused by the platform rather than by the
 * implementation start with `engine:` (QuickJS as componentize-qjs builds it: no `structuredClone`,
 * no `WebAssembly`) or `runner:` (the test environment), and known bugs with `our bug:`.
 *
 * Enabling an area once its implementation lands: make sure `src/wintertc/index.ts` exports the
 * globals in `requires`, run `WPT_UPDATE=1 WPT_AREAS=<name> pnpm run test:wintertc`, then triage
 * the "needs triage" comments in the regenerated file.
 */

import type { WptArea } from "./types.js";

import consoleExpectations from "./expectations/console.js";
import domAbort from "./expectations/dom-abort.js";
import domEvents from "./expectations/dom-events.js";
import encoding from "./expectations/encoding.js";
import hrTime from "./expectations/hr-time.js";
import htmlAtob from "./expectations/html-atob.js";
import htmlMicrotaskQueuing from "./expectations/html-microtask-queuing.js";
import htmlTimers from "./expectations/html-timers.js";
import webcrypto from "./expectations/webcrypto.js";
import webmessaging from "./expectations/webmessaging.js";

/** All areas, in run order. */
export const AREAS: WptArea[] = [
  {
    name: "dom-events",
    root: "dom/events",
    requires: ["Event", "EventTarget"],
    expectations: domEvents,
  },
  {
    name: "dom-abort",
    root: "dom/abort",
    requires: ["AbortController", "AbortSignal"],
    expectations: domAbort,
  },
  {
    name: "encoding",
    root: "encoding",
    requires: ["TextEncoder", "TextDecoder"],
    expectations: encoding,
  },
  {
    name: "html-atob",
    root: "html/webappapis/atob",
    requires: ["atob", "btoa"],
    expectations: htmlAtob,
  },
  {
    name: "html-microtask-queuing",
    root: "html/webappapis/microtask-queuing",
    requires: ["queueMicrotask"],
    expectations: htmlMicrotaskQueuing,
  },
  {
    name: "html-timers",
    root: "html/webappapis/timers",
    requires: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    expectations: htmlTimers,
  },
  {
    name: "webmessaging",
    root: "webmessaging",
    requires: ["MessageChannel", "MessagePort", "MessageEvent"],
    expectations: webmessaging,
  },
  { name: "hr-time", root: "hr-time", requires: ["performance"], expectations: hrTime },
  {
    name: "webcrypto",
    root: "WebCryptoAPI",
    // A separate draft, which WinterTC doesn't include.
    exclude: ["modern-algos"],
    requires: ["crypto", "Crypto", "SubtleCrypto", "CryptoKey"],
    host: ["crypto"],
    expectations: webcrypto,
  },
  { name: "console", root: "console", requires: ["console"], expectations: consoleExpectations },
];
