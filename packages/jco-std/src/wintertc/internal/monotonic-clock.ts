/**
 * The monotonic clock and host waits, on `wasi:clocks/monotonic-clock@0.3.0`. Used by timers,
 * `performance.now()`, `Event.timeStamp`, `MessagePort` delivery and `AbortSignal.timeout()`.
 *
 * A wait is a `wait-for` call. While it is pending it keeps the current task alive. Cancelling it
 * cancels the import call, which ends the host wait. componentize-qjs only cancels an import call
 * from the export call that started it: a wait started in one export call and cancelled from
 * another (say, two `wasi:http/handler` requests) still runs to its deadline, though code waiting
 * on it doesn't run.
 */
import { now, waitFor } from "wasi:clocks/monotonic-clock@0.3.0";

import { callUntilBlocked, cancelCall } from "./wit.js";

/** Nanoseconds per millisecond. */
const NS_PER_MS = 1_000_000;

/**
 * The shortest wait, in milliseconds. Under componentize-qjs a zero-length `wait-for` completes
 * without returning to the host, so code waiting on it would run from a promise job, ahead of jobs
 * already queued. A longer wait normally makes the component yield, so queued promise jobs run
 * first, as the HTML event loop requires for timers, `MessagePort` delivery and
 * `AbortSignal.timeout()`. On a busy host even this wait can be over before the call returns, so
 * `PendingSleep` also repeats a wait that didn't block.
 */
const MIN_WAIT_MS = 1;

/**
 * The largest `u64`, the longest `wait-for`. A string, since jco's bundler target flags BigInt
 * literals and module scope may not call `BigInt()`.
 */
const MAX_U64 = "0xffffffffffffffff";

/**
 * The first reading, in nanoseconds: the time origin of `performance` and `Event.timeStamp` (HR-Time
 * § 4). Readings are relative to it, so they stay exact as numbers.
 */
let origin: bigint | null = null;

/**
 * Milliseconds since the time origin, when this component first read the clock, with nanosecond precision.
 *
 * @returns The current monotonic time.
 */
export function monotonicNow(): number {
  // Read again after setting the origin, so that even the first result is positive.
  origin ??= now();
  return Number(now() - origin) / NS_PER_MS;
}

/**
 * A host wait that can be cancelled before it ends.
 *
 * While pending, the wait keeps the current task alive. After `cancel()`, `done` never settles, so
 * code waiting on it doesn't run.
 */
export class PendingSleep {
  /** Resolves once the wait has lasted at least the requested time, unless cancelled first. */
  readonly done: Promise<void>;
  /** The pending `wait-for` call. */
  readonly #call: Promise<void>;
  #cancelled: boolean = false;

  /**
   * Call `wait-for`.
   *
   * @param ms - The delay; non-finite values and values below 1 ms mean 1 ms (see `MIN_WAIT_MS`).
   */
  constructor(ms: number) {
    const delay = Number.isFinite(ms) && ms > MIN_WAIT_MS ? ms : MIN_WAIT_MS;
    const ns = BigInt(Math.ceil(delay * NS_PER_MS));
    const max = BigInt(MAX_U64);
    this.#call = callUntilBlocked(() => waitFor(ns > max ? max : ns));
    // A cancelled call rejects, or may still resolve if it finished first; either way `done`
    // stays pending once cancelled.
    this.done = new Promise<void>((resolve) => {
      this.#call.then(
        () => {
          if (!this.#cancelled) {
            resolve();
          }
        },
        () => undefined,
      );
    });
  }

  /** Stop waiting and cancel the `wait-for` call. Repeated calls are harmless. */
  cancel(): void {
    if (this.#cancelled) {
      return;
    }
    this.#cancelled = true;
    cancelCall(this.#call);
  }
}

/**
 * Resolve after at least `ms` milliseconds: a wait that is never cancelled.
 *
 * @param ms - The delay; non-finite values and values below 1 ms mean 1 ms.
 * @returns A promise that resolves after the delay.
 */
export function sleep(ms: number): Promise<void> {
  return new PendingSleep(ms).done;
}
