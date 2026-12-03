/**
 * The wall clock, on `wasi:clocks/system-clock@0.3.0`. Used by `performance.timeOrigin` and
 * `File.lastModified`.
 */
import { now } from "wasi:clocks/system-clock@0.3.0";

/** Milliseconds per second. */
const MS_PER_SECOND = 1000;

/** Nanoseconds per millisecond. */
const NS_PER_MS = 1_000_000;

/**
 * Milliseconds since the Unix epoch.
 *
 * @returns The current time.
 */
export function wallClockNow(): number {
  const instant = now();
  return Number(instant.seconds) * MS_PER_SECOND + instant.nanoseconds / NS_PER_MS;
}
