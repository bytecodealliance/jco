/**
 * `AbortController` and `AbortSignal` (DOM § 3.1, § 3.2).
 *
 * `AbortSignal.any()` links a dependent signal to its sources weakly in both directions, as the
 * spec's weak sets do. A source keeps a dependent alive only while the dependent is not aborted
 * and something observes it (an `abort` listener, an `onabort` handler or an abort algorithm), so
 * an unobserved dependent can be collected while its sources live on. Dead links are pruned when a
 * source gains new dependents.
 *
 * Spec deviations:
 * - `AbortSignal.timeout()` waits on `wasi:clocks/monotonic-clock`, and a pending wait keeps the
 *   current task alive until it ends, even when nothing observes the signal.
 * - `Symbol.toStringTag` is an accessor on each prototype rather than a data property.
 */
import { DOMException } from "./dom-exception.js";
import { Event, EventTarget } from "./events.js";
import type {
  AddEventListenerOptions,
  EventHandler,
  EventListenerOptions,
  EventListenerOrEventListenerObject,
} from "./events.js";
import { sleep } from "./internal/monotonic-clock.js";
import { checkArgumentCount } from "./internal/webidl.js";

/** An abort algorithm: internal steps run, before the `abort` event, when the signal aborts. */
export type AbortAlgorithm = () => void;

/** The events an `AbortSignal` fires, keyed by type. */
export interface AbortSignalEventMap {
  abort: Event;
}

/** The link between a source signal and one of its dependents, shared by both. */
class DependentLink {
  readonly source: WeakRef<AbortSignal>;
  readonly dependent: WeakRef<AbortSignal>;
  /** The dependent, held strongly while it is observed; `null` otherwise. */
  retained: AbortSignal | null = null;

  constructor(source: AbortSignal, dependent: AbortSignal) {
    this.source = new WeakRef(source);
    this.dependent = new WeakRef(dependent);
  }
}

/** The number of dependent links a source holds before it first prunes dead ones. */
const MIN_PRUNE_THRESHOLD = 16;

/** Set while `createSignal()` runs, so the constructor can refuse direct construction. */
let constructing = false;

/**
 * Create a signal, bypassing the illegal-constructor check.
 *
 * @returns A new, not aborted signal.
 */
function createSignal(): AbortSignal {
  constructing = true;
  try {
    return new AbortSignal();
  } finally {
    constructing = false;
  }
}

/** The signal's `addEventListener` and `removeEventListener`, typed by `AbortSignalEventMap`. */
// Only method signatures are merged, and `EventTarget` implements them, as in lib.dom.d.ts.
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging
export interface AbortSignal {
  addEventListener<K extends keyof AbortSignalEventMap>(
    type: K,
    listener: (this: AbortSignal, event: AbortSignalEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof AbortSignalEventMap>(
    type: K,
    listener: (this: AbortSignal, event: AbortSignalEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
}

/** A signal that reports whether, and why, an operation was aborted. */
export class AbortSignal extends EventTarget {
  #reasonValue: unknown = undefined;
  #isAborted: boolean = false;
  #algorithms: AbortAlgorithm[] = [];
  #dependent: boolean = false;
  /** Links to this signal's sources, when it is dependent. */
  #sourceLinks: DependentLink[] = [];
  /** Links to the dependents of this signal, in the order they were created. */
  #dependentLinks: DependentLink[] = [];
  #pruneThreshold: number = MIN_PRUNE_THRESHOLD;

  /**
   * Signals are created by `AbortController` and the static factories.
   *
   * @throws `TypeError` when called directly.
   */
  constructor() {
    if (!constructing) {
      throw new TypeError("Illegal constructor");
    }
    super();
  }

  /**
   * A signal that is already aborted.
   *
   * @param reason - The abort reason, any value; defaults to an `AbortError` `DOMException`.
   * @returns The aborted signal.
   */
  static abort(reason?: unknown): AbortSignal {
    const signal = createSignal();
    signal.#reasonValue = reason === undefined ? defaultReason() : reason;
    signal.#isAborted = true;
    return signal;
  }

  /**
   * A signal that aborts with a `TimeoutError` `DOMException` after `milliseconds`.
   *
   * @param milliseconds - The delay (WebIDL `unsigned long long`, enforced range).
   * @returns The signal.
   * @throws `TypeError` if `milliseconds` is missing or out of range.
   */
  static timeout(milliseconds: number): AbortSignal {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'timeout' on 'AbortSignal'");
    const ms = Math.trunc(milliseconds);
    if (!Number.isFinite(ms) || ms < 0 || ms > Number.MAX_SAFE_INTEGER) {
      throw new TypeError(
        "Failed to execute 'timeout': value is outside the 'unsigned long long' value range",
      );
    }
    const signal = createSignal();
    sleep(ms).then(() =>
      signal._signalAbort(new DOMException("The operation timed out.", "TimeoutError")),
    );
    return signal;
  }

  /**
   * A signal that aborts when any of `signals` aborts, with that signal's reason.
   *
   * @param signals - The source signals: any iterable of `AbortSignal`s.
   * @returns The dependent signal.
   * @throws `TypeError` if `signals` is missing, not iterable, or holds something other than an
   *   `AbortSignal`.
   */
  static any(signals: Iterable<AbortSignal>): AbortSignal {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'any' on 'AbortSignal'");
    const list: AbortSignal[] = [];
    for (const signal of signals) {
      if (!(signal instanceof AbortSignal)) {
        throw new TypeError(
          "Failed to execute 'any' on 'AbortSignal': element is not of type 'AbortSignal'",
        );
      }
      list.push(signal);
    }

    const result = createSignal();
    for (const signal of list) {
      if (signal.#isAborted) {
        result.#reasonValue = signal.#reasonValue;
        result.#isAborted = true;
        return result;
      }
    }

    result.#dependent = true;
    const linked: AbortSignal[] = [];
    for (const signal of list) {
      // A dependent signal's sources are never themselves dependent, so `any()` of `any()` links
      // straight to the original sources.
      const sources = signal.#dependent ? signal.#liveSources() : [signal];
      for (const source of sources) {
        if (linked.indexOf(source) >= 0) {
          continue;
        }
        linked.push(source);
        const link = new DependentLink(source, result);
        result.#sourceLinks.push(link);
        source.#addDependentLink(link);
      }
    }
    return result;
  }

  /** Whether the signal has aborted. */
  get aborted(): boolean {
    return this.#isAborted;
  }

  /** The abort reason, or `undefined` while not aborted. Any value, not necessarily an `Error`. */
  get reason(): unknown {
    return this.#reasonValue;
  }

  /**
   * Throw the abort reason if the signal has aborted.
   *
   * @throws The abort reason.
   */
  throwIfAborted(): void {
    if (this.#isAborted) {
      throw this.#reasonValue;
    }
  }

  /** Handler for the `abort` event. */
  get onabort(): EventHandler<Event, AbortSignal> {
    return this.getEventHandler<Event, AbortSignal>("abort");
  }

  set onabort(handler: EventHandler<Event, AbortSignal>) {
    this.setEventHandler<Event, AbortSignal>("abort", handler);
  }

  /** `"AbortSignal"`. */
  override get [Symbol.toStringTag](): string {
    return "AbortSignal";
  }

  /**
   * @internal Run `algorithm` when the signal aborts (DOM "add" an abort algorithm). Does nothing
   * if already aborted.
   *
   * @param algorithm - The steps to run.
   */
  _addAlgorithm(algorithm: AbortAlgorithm): void {
    if (this.#isAborted) {
      return;
    }
    this.#algorithms.push(algorithm);
    this.#updateRetention();
  }

  /**
   * @internal Stop running `algorithm` on abort (DOM "remove" an abort algorithm).
   *
   * @param algorithm - Steps previously added.
   */
  _removeAlgorithm(algorithm: AbortAlgorithm): void {
    const index = this.#algorithms.indexOf(algorithm);
    if (index < 0) {
      return;
    }
    this.#algorithms.splice(index, 1);
    this.#updateRetention();
  }

  /**
   * @internal The DOM "signal abort" algorithm.
   *
   * @param reason - The abort reason, any value; `undefined` means an `AbortError` `DOMException`.
   */
  _signalAbort(reason: unknown): void {
    if (this.#isAborted) {
      return;
    }
    this.#reasonValue = reason === undefined ? defaultReason() : reason;
    this.#isAborted = true;

    // Mark every dependent aborted first, so their state is consistent while any listener runs.
    const toAbort: AbortSignal[] = [];
    for (const link of this.#dependentLinks) {
      const dependent = link.dependent.deref();
      if (dependent === undefined || dependent.#isAborted) {
        continue;
      }
      dependent.#reasonValue = this.#reasonValue;
      dependent.#isAborted = true;
      toAbort.push(dependent);
    }

    this.#runAbortSteps();
    for (const dependent of toAbort) {
      dependent.#runAbortSteps();
    }
  }

  /**
   * @internal Track `abort` listeners, which decide whether this signal's sources keep it alive.
   *
   * @param type - The event type whose listeners changed.
   */
  override _listenersChanged(type: string): void {
    if (type === "abort") {
      this.#updateRetention();
    }
  }

  /** The DOM "run the abort steps": algorithms, then the trusted `abort` event. */
  #runAbortSteps(): void {
    const algorithms = this.#algorithms;
    this.#algorithms = [];
    for (const algorithm of algorithms) {
      algorithm();
    }

    this.#detachFromSources();
    this.#dependentLinks = [];

    const event = new Event("abort");
    event._isTrusted = true;
    this._dispatch(event);
  }

  /**
   * The sources of a dependent signal that have not been collected.
   *
   * @returns The live source signals.
   */
  #liveSources(): AbortSignal[] {
    const sources: AbortSignal[] = [];
    for (const link of this.#sourceLinks) {
      const source = link.source.deref();
      if (source !== undefined) {
        sources.push(source);
      }
    }
    return sources;
  }

  /**
   * Add a link to a new dependent, first dropping links to dependents that were collected once the
   * list has grown past the prune threshold.
   *
   * @param link - The link.
   */
  #addDependentLink(link: DependentLink): void {
    if (this.#dependentLinks.length >= this.#pruneThreshold) {
      this.#dependentLinks = this.#dependentLinks.filter(
        (existing) => existing.dependent.deref() !== undefined,
      );
      this.#pruneThreshold = Math.max(MIN_PRUNE_THRESHOLD, this.#dependentLinks.length * 2);
    }
    this.#dependentLinks.push(link);
  }

  /**
   * Have this dependent's sources hold it strongly while it is not aborted and observed, and only
   * weakly otherwise (the DOM rule for when an `AbortSignal` may be garbage collected).
   */
  #updateRetention(): void {
    if (this.#sourceLinks.length === 0) {
      return;
    }
    const observed =
      !this.#isAborted && (this.#algorithms.length > 0 || this._hasListeners("abort"));
    for (const link of this.#sourceLinks) {
      link.retained = observed ? this : null;
    }
  }

  /** Remove this signal from its sources' dependent lists. */
  #detachFromSources(): void {
    for (const link of this.#sourceLinks) {
      link.retained = null;
      const source = link.source.deref();
      if (source === undefined) {
        continue;
      }
      const index = source.#dependentLinks.indexOf(link);
      if (index >= 0) {
        source.#dependentLinks.splice(index, 1);
      }
    }
    this.#sourceLinks = [];
  }
}

/** Controls an `AbortSignal`. */
export class AbortController {
  readonly #signalValue: AbortSignal;

  /** Create a controller with a fresh signal. */
  constructor() {
    this.#signalValue = createSignal();
  }

  /** The controlled signal. */
  get signal(): AbortSignal {
    return this.#signalValue;
  }

  /**
   * Abort the signal.
   *
   * @param reason - The abort reason, any value; defaults to an `AbortError` `DOMException`.
   */
  abort(reason?: unknown): void {
    this.#signalValue._signalAbort(reason);
  }

  /** `"AbortController"`. */
  get [Symbol.toStringTag](): string {
    return "AbortController";
  }
}

/**
 * Abort `signal` (DOM "signal abort"), for other modules such as `fetch`.
 *
 * @param signal - The signal.
 * @param reason - The abort reason, any value; defaults to an `AbortError` `DOMException`.
 */
export function signalAbort(signal: AbortSignal, reason?: unknown): void {
  signal._signalAbort(reason);
}

/**
 * The default abort reason.
 *
 * @returns A new `AbortError` `DOMException`.
 */
function defaultReason(): DOMException {
  return new DOMException("signal is aborted without reason", "AbortError");
}
