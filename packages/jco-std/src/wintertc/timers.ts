/**
 * `setTimeout()`, `setInterval()`, `clearTimeout()` and `clearInterval()` (HTML § 8.6), on
 * `wasi:clocks/monotonic-clock@0.3.0`.
 *
 * One scheduler keeps every active timer and holds one host wait (a `wait-for` call) for the
 * earliest deadline. When the earliest deadline changes (an
 * earlier timer is added, or the earliest one is cleared) the wait is cancelled and a new one
 * started; when no timer is left it is cancelled, so cleared timers don't keep the task alive.
 * Each due timer runs in its own task (its own wait's callback), so microtasks queued by one
 * callback run before the next timer fires. Timers with the same deadline run in the order they
 * were scheduled. Nesting levels are tracked as HTML specifies: once timers are nested more than
 * five deep (including each repetition of an interval), timeouts below 4 ms are raised to 4 ms.
 *
 * Spec deviations:
 * - Handlers must be functions; string handlers (which would need `eval`) throw `TypeError`.
 * - componentize-qjs cancels a `wait-for` call only from the export call that started it. A
 *   timer cleared from another export call (say, a later `wasi:http/handler` request) still holds
 *   its wait until the deadline and keeps that task alive until then; the callback doesn't run.
 * - There is no global object, so exceptions thrown by callbacks fire their `error` event at the
 *   error target from `report-error.ts`.
 */
import { monotonicNow, startSleep } from "./internal/monotonic-clock.js";
import type { PendingSleep } from "./internal/monotonic-clock.js";
import { reportException } from "./events.js";

/** A value that can be passed through to a timer callback: any value. */
export type TimerArgument = unknown;

/** The HTML nesting level above which short timeouts are clamped. */
const MAX_NESTING = 5;

/** The minimum timeout once the nesting level exceeds `MAX_NESTING`, in milliseconds. */
const CLAMPED_TIMEOUT = 4;

/** An active timer. */
class Timer {
  readonly id: number;
  readonly callback: () => void;
  readonly repeat: boolean;
  readonly timeout: number;
  deadline: number = 0;
  nesting: number = 0;

  constructor(id: number, callback: () => void, repeat: boolean, timeout: number) {
    this.id = id;
    this.callback = callback;
    this.repeat = repeat;
    this.timeout = timeout;
  }
}

/** The timers of this component and the host wait outstanding for them. */
class Scheduler {
  readonly timers: Map<number, Timer> = new Map();
  nextId: number = 1;
  /** The active timers by deadline, ties in the order they were scheduled. */
  readonly queue: Timer[] = [];
  currentNesting: number = 0;
  /** The pending host wait, if any. */
  armed: PendingSleep | null = null;
  /** The deadline `armed` waits for. */
  armedDeadline: number = 0;

  constructor() {}

  /**
   * Create and schedule a timer.
   *
   * @param callback - The callback with its arguments bound.
   * @param timeout - The requested timeout.
   * @param repeat - Whether it is an interval.
   * @returns The timer id.
   */
  add(callback: () => void, timeout: number, repeat: boolean): number {
    const id = this.nextId++;
    const timer = new Timer(id, callback, repeat, timeout);
    this.timers.set(id, timer);
    this.schedule(timer, this.currentNesting + 1);
    return id;
  }

  /**
   * Remove a timer, if active.
   *
   * @param id - The timer id.
   */
  remove(id: number): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      this.timers.delete(id);
      this.unqueue(timer);
      this.arm();
    }
  }

  /**
   * Compute a timer's deadline from its nesting level and arrange to wake for it.
   *
   * @param timer - The timer.
   * @param nesting - Its nesting level.
   */
  private schedule(timer: Timer, nesting: number): void {
    let timeout = timer.timeout;
    if (nesting > MAX_NESTING && timeout < CLAMPED_TIMEOUT) {
      timeout = CLAMPED_TIMEOUT;
    }
    timer.nesting = nesting;
    timer.deadline = monotonicNow() + timeout;
    // Search from the end: a new timer is usually among the last due.
    const index = this.queue.findLastIndex((queued) => queued.deadline <= timer.deadline);
    this.queue.splice(index + 1, 0, timer);
    this.arm();
  }

  /**
   * Take a timer out of the queue, unless it already is, as while its callback runs.
   *
   * @param timer - The timer.
   */
  private unqueue(timer: Timer): void {
    const index = this.queue.indexOf(timer);
    if (index >= 0) {
      this.queue.splice(index, 1);
    }
  }

  /**
   * Make the pending host wait match the earliest deadline: keep it if it already does, otherwise
   * cancel it and, if a timer is still active, start one for that timer's deadline.
   */
  private arm(): void {
    const next = this.queue[0];
    const current = this.armed;
    if (current !== null) {
      if (next !== undefined && this.armedDeadline === next.deadline) {
        return;
      }
      this.armed = null;
      current.cancel();
    }
    if (next === undefined) {
      return;
    }

    const deadline = next.deadline;
    // `startSleep` waits at least 1 ms, so the callback runs after promise jobs already queued.
    const sleep = startSleep(deadline - monotonicNow());
    this.armed = sleep;
    this.armedDeadline = deadline;
    sleep.done.then(() => this.wake(sleep));
  }

  /**
   * A host wait finished: run the earliest timer if it is due, then wait for the next one.
   *
   * @param sleep - The wait that finished; ignored unless it is still the armed one.
   */
  private wake(sleep: PendingSleep): void {
    if (this.armed !== sleep) {
      return;
    }
    this.armed = null;

    const timer = this.queue[0];
    if (timer !== undefined && timer.deadline <= monotonicNow()) {
      this.run(timer);
    }
    this.arm();
  }

  /**
   * Run one timer's callback, then reschedule it if it is a still-active interval.
   *
   * @param timer - The due timer.
   */
  private run(timer: Timer): void {
    this.unqueue(timer);
    if (!timer.repeat) {
      this.timers.delete(timer.id);
    }
    const previousNesting = this.currentNesting;
    this.currentNesting = timer.nesting;
    try {
      timer.callback();
    } catch (e) {
      reportException(e);
    } finally {
      this.currentNesting = previousNesting;
    }
    if (timer.repeat && this.timers.get(timer.id) === timer) {
      this.schedule(timer, timer.nesting + 1);
    }
  }
}

let scheduler: Scheduler | null = null;

/**
 * The timer scheduler.
 *
 * @returns The scheduler, created on first use.
 */
function timers(): Scheduler {
  if (scheduler === null) {
    scheduler = new Scheduler();
  }
  return scheduler;
}

/**
 * Convert a timeout as WebIDL `long` does, then clamp negatives to 0.
 *
 * @param timeout - The requested timeout.
 * @returns A non-negative integer number of milliseconds.
 */
function normalizeTimeout(timeout: number | undefined): number {
  // `| 0` truncates and wraps as WebIDL `long` does; NaN and infinities become 0.
  return Math.max(0, Number(timeout) | 0);
}

/**
 * Bind a handler to its arguments, after checking it is a function.
 *
 * @param handler - The callback.
 * @param args - Its arguments.
 * @returns A callback taking no arguments.
 */
function bind<A extends TimerArgument[]>(handler: (...args: A) => unknown, args: A): () => void {
  if (typeof handler !== "function") {
    throw new TypeError("Timer handlers must be functions; string handlers are not supported");
  }
  return (): void => {
    handler(...args);
  };
}

/**
 * Call `handler` once, after at least `timeout` milliseconds.
 *
 * @param handler - The callback.
 * @param timeout - The delay in milliseconds; defaults to 0.
 * @param args - Arguments passed to `handler`.
 * @returns A positive id for `clearTimeout`.
 */
export function setTimeout<A extends TimerArgument[]>(
  handler: (...args: A) => unknown,
  timeout?: number,
  ...args: A
): number {
  return timers().add(bind(handler, args), normalizeTimeout(timeout), false);
}

/**
 * Call `handler` every `timeout` milliseconds until cleared.
 *
 * @param handler - The callback.
 * @param timeout - The interval in milliseconds; defaults to 0.
 * @param args - Arguments passed to `handler`.
 * @returns A positive id for `clearInterval`.
 */
export function setInterval<A extends TimerArgument[]>(
  handler: (...args: A) => unknown,
  timeout?: number,
  ...args: A
): number {
  return timers().add(bind(handler, args), normalizeTimeout(timeout), true);
}

/**
 * Cancel a timer created by `setTimeout` (or `setInterval`; the ids are shared).
 *
 * @param id - The timer id; unknown ids are ignored.
 */
export function clearTimeout(id?: number): void {
  if (scheduler === null) {
    return;
  }
  scheduler.remove(Number(id));
}

/**
 * Cancel a timer created by `setInterval` (or `setTimeout`; the ids are shared).
 *
 * @param id - The timer id; unknown ids are ignored.
 */
export function clearInterval(id?: number): void {
  if (scheduler === null) {
    return;
  }
  scheduler.remove(Number(id));
}
