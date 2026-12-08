/**
 * The time origin shared by `performance` and `Event.timeStamp` (HR-Time § 4).
 *
 * The origin is captured the first time any of these functions runs, since these modules have no
 * module initialisation step. It is a monotonic reading; `performance.timeOrigin` adds the wall-clock
 * time at that moment (see `performance.ts`), so modules that only need relative times don't import
 * the wall clock.
 */
import { monotonicNow } from "./monotonic-clock.js";

let origin: number | null = null;

/**
 * The origin as a monotonic reading, captured on first use.
 *
 * @returns The monotonic time of the origin.
 */
function monotonicOrigin(): number {
  if (origin === null) {
    origin = monotonicNow();
  }
  return origin;
}

/**
 * The current high resolution time relative to the time origin, in milliseconds.
 *
 * @returns Milliseconds since the time origin.
 */
export function relativeHighResNow(): number {
  const start = monotonicOrigin();
  return monotonicNow() - start;
}
