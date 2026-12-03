/**
 * `Performance` and `performance` (HR-Time § 5), with `now()`, `timeOrigin` and `toJSON()`.
 *
 * The time origin is captured the first time `performance` (or `Event.timeStamp`) reads a clock, as
 * these modules have no initialisation step.
 *
 * Spec deviations:
 * - No marks, measures or entries (Performance Timeline and User Timing, which WinterTC does not
 *   require).
 * - Times are not coarsened beyond what the host clock reports.
 */
import { EventTarget } from "./events.js";
import { relativeHighResNow } from "./internal/time-origin.js";
import { wallClockNow } from "./internal/wall-clock.js";

/** The result of `Performance.toJSON()`. */
export interface PerformanceJSON {
  timeOrigin: number;
}

/** Whether this module is creating the `performance` instance. */
let constructing = false;

/** The wall-clock time at the time origin, read on first use. */
let wallOrigin: number | null = null;

/**
 * The time origin as milliseconds since the Unix epoch: the wall clock now, less the time elapsed
 * since the origin. Computed once, so it never changes.
 *
 * @returns The wall-clock time at the origin.
 */
function timeOriginWall(): number {
  if (wallOrigin === null) {
    const elapsed = relativeHighResNow();
    wallOrigin = wallClockNow() - elapsed;
  }
  return wallOrigin;
}

/** High resolution time. */
export class Performance extends EventTarget {
  /** `"Performance"`, for `Object.prototype.toString`. */
  override get [Symbol.toStringTag](): string {
    return "Performance";
  }

  /** Not for user code: the only instance is `performance`. */
  constructor() {
    if (!constructing) {
      throw new TypeError("Illegal constructor");
    }
    super();
  }

  /**
   * Milliseconds since the time origin, from `wasi:clocks/monotonic-clock`.
   *
   * @returns The current high resolution time.
   */
  now(): number {
    return relativeHighResNow();
  }

  /** The time origin, in milliseconds since the Unix epoch, from `wasi:clocks/system-clock`. */
  get timeOrigin(): number {
    return timeOriginWall();
  }

  /**
   * The serializable attributes.
   *
   * @returns An object with `timeOrigin`.
   */
  toJSON(): PerformanceJSON {
    return { timeOrigin: this.timeOrigin };
  }
}

/**
 * Create the `performance` instance.
 *
 * @returns The instance.
 */
function createPerformance(): Performance {
  constructing = true;
  try {
    return new Performance();
  } finally {
    constructing = false;
  }
}

/** The `performance` object. */
// Creating it only allocates an empty listener list: no clock is read until a member is used.
export const performance: Performance = /* @__PURE__ */ createPerformance();
