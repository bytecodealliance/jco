/**
 * `queueMicrotask()` (HTML § 8.7).
 *
 * An exception thrown by the callback is reported with `reportError` semantics (an `error` event,
 * then the console) rather than becoming an unhandled promise rejection.
 *
 * Spec deviations:
 * - There is no global object, so the `error` event is fired at `errorTarget()` (see
 *   `report-error.ts`).
 */
import { reportException } from "./events.js";

/**
 * Queue `callback` to run as a microtask.
 *
 * @param callback - The function to run.
 * @throws `TypeError` if `callback` is not a function.
 */
export function queueMicrotask(callback: () => void): void {
  if (typeof callback !== "function") {
    throw new TypeError(
      "Failed to execute 'queueMicrotask': parameter 1 is not of type 'Function'",
    );
  }
  Promise.resolve().then(() => {
    try {
      callback();
    } catch (e) {
      reportException(e);
    }
  });
}
