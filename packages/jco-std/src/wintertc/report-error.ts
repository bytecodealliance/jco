/**
 * `reportError()` (HTML § 8.1.6.3) and the error target that stands in for the global object's
 * `error` event.
 *
 * Spec deviations:
 * - There is no global object, so the `error` `ErrorEvent` is fired at the target returned by
 *   `errorTarget()` instead. Canceling it (`preventDefault()`) suppresses the console output, as
 *   canceling the global `error` event does. `filename`, `lineno` and `colno` are not known and are
 *   left empty.
 * - `errorTarget` is a function returning the target, not a property, because modules here may
 *   not create objects at module scope.
 *
 * Non-standard additions:
 * - `errorTarget()`; see its documentation for why it exists.
 */
import { getErrorTarget, reportException } from "./events.js";
import type { ErrorTarget } from "./events.js";
import { checkArgumentCount } from "./internal/webidl.js";

/**
 * Report an exception as if it were uncaught: fire an `error` event at `errorTarget()`, then write
 * it to the console's error output unless a listener canceled the event.
 *
 * @param e - The exception: any value.
 * @throws `TypeError` if `e` is missing.
 */
export function reportError(e: unknown): void {
  checkArgumentCount(arguments.length, 1, "Failed to execute 'reportError'");
  reportException(e);
}

/**
 * The target that receives an `error` `ErrorEvent` for each reported exception: those passed to
 * `reportError`, and those thrown by event listeners, microtasks, timer callbacks and message
 * handlers.
 *
 * Non-standard: HTML fires these events at the global object, which the polyfills don't install
 * anything on. Listening here (and calling `preventDefault()` to suppress the console output) is
 * the equivalent of `addEventListener("error", …)` on the global.
 *
 * @returns The error target, created on first use.
 */
export function errorTarget(): ErrorTarget {
  return getErrorTarget();
}
