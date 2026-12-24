/**
 * `Event`, `EventTarget` (DOM § 2), `CustomEvent` (DOM § 2.4), `ErrorEvent` and
 * `PromiseRejectionEvent` (HTML § 8.1.7).
 *
 * There is no node tree, so the event path is always the target alone: `eventPhase` is `AT_TARGET`
 * during dispatch, `composedPath()` returns `[currentTarget]`, and `bubbles`, `composed` and
 * `capture` are recorded but have no effect beyond listener identity.
 *
 * `EventTarget` is not generic. As in TypeScript's DOM library, subclasses that fire particular
 * events (`AbortSignal`, `MessagePort`) declare `addEventListener` overloads keyed by an event map,
 * so a listener for `"message"` receives a `MessageEvent`; any other type receives an `Event`.
 *
 * Spec deviations:
 * - There is no global object. Exceptions thrown by listeners, and values passed to `reportError`,
 *   fire their `error` `ErrorEvent` at the target returned by `getErrorTarget()`.
 * - `PromiseRejectionEvent` is never fired: detecting unhandled rejections needs an engine hook.
 * - `Event.timeStamp` is the time of the first dispatch (or of the first read, if earlier) rather than
 *   of creation: an event may be created at module scope, where the clock must not be read.
 * - `Symbol.toStringTag` is an accessor on each prototype rather than a data property.
 */
import type { AbortSignal } from "./abort.js";
import { DOMException } from "./dom-exception.js";
import { describeError, writeLine } from "./internal/console-output.js";
import { relativeHighResNow } from "./internal/time-origin.js";

/** A listener function (DOM `EventListener` callback interface, function form). */
export interface EventListener {
  (event: Event): void;
}

/** A listener object (DOM `EventListener` callback interface, object form). */
export interface EventListenerObject {
  handleEvent(event: Event): void;
}

/** Either form of DOM `EventListener`. */
export type EventListenerOrEventListenerObject = EventListener | EventListenerObject;

/**
 * An event handler attribute value (HTML `EventHandler`). `this` is the event's current target.
 * Returning `false` cancels the event.
 */
export type EventHandler<E extends Event = Event, T extends EventTarget = EventTarget> =
  | ((this: T, event: E) => unknown)
  | null;

/** `EventInit` dictionary. */
export interface EventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
}

/** `EventListenerOptions` dictionary. */
export interface EventListenerOptions {
  capture?: boolean;
}

/** `AddEventListenerOptions` dictionary. */
export interface AddEventListenerOptions extends EventListenerOptions {
  once?: boolean;
  passive?: boolean;
  signal?: AbortSignal;
}

/**
 * @internal Throw the `TypeError` WebIDL requires when an operation or constructor gets fewer
 * arguments than it has required parameters.
 *
 * @param present - `arguments.length`.
 * @param required - The number of required parameters.
 * @param context - The operation, such as `"Failed to construct 'Event'"`.
 * @throws `TypeError` if `present` is less than `required`.
 */
export function checkArgumentCount(present: number, required: number, context: string): void {
  if (present >= required) {
    return;
  }
  const noun = required === 1 ? "argument" : "arguments";
  throw new TypeError(`${context}: ${required} ${noun} required, but only ${present} present.`);
}

/**
 * The getter of the `[LegacyUnforgeable]` `isTrusted` attribute, shared by every event.
 *
 * @returns Whether the implementation dispatched the event.
 * @throws `TypeError` if `this` is not an `Event`.
 */
function isTrustedGetter(this: unknown): boolean {
  if (!(this instanceof Event)) {
    throw new TypeError("Illegal invocation");
  }
  return this._isTrusted;
}

/** An event, dispatched to an `EventTarget`. */
export class Event {
  static readonly NONE: number = 0;
  static readonly CAPTURING_PHASE: number = 1;
  static readonly AT_TARGET: number = 2;
  static readonly BUBBLING_PHASE: number = 3;

  /**
   * Whether the implementation, rather than `dispatchEvent()`, dispatched the event. An own
   * accessor property of each event, as `[LegacyUnforgeable]` requires.
   */
  declare readonly isTrusted: boolean;

  /** @internal Dispatch state, shared with `EventTarget`. */
  _type: string;
  /** @internal */
  _target: EventTarget | null = null;
  /** @internal */
  _currentTarget: EventTarget | null = null;
  /** @internal */
  _eventPhase: number = 0;
  /** @internal */
  _bubbles: boolean = false;
  /** @internal */
  _cancelable: boolean = false;
  /** @internal */
  _composed: boolean = false;
  /** @internal */
  _stopPropagation: boolean = false;
  /** @internal */
  _stopImmediatePropagation: boolean = false;
  /** @internal */
  _canceled: boolean = false;
  /** @internal */
  _inPassiveListener: boolean = false;
  /** @internal */
  _initialized: boolean = true;
  /** @internal */
  _dispatching: boolean = false;
  /** @internal Set by the implementation for events it dispatches itself. */
  _isTrusted: boolean = false;
  /** `timeStamp`, or `null` until it is first needed. */
  #timeStamp: number | null = null;

  /**
   * Create an event.
   *
   * @param type - The event type, such as `"abort"`.
   * @param eventInitDict - `bubbles`, `cancelable` and `composed`.
   * @throws `TypeError` if `type` is missing.
   */
  constructor(type: string, eventInitDict?: EventInit) {
    checkArgumentCount(arguments.length, 1, "Failed to construct 'Event'");
    Object.defineProperty(this, "isTrusted", {
      get: isTrustedGetter,
      enumerable: true,
      configurable: false,
    });
    this._type = String(type);
    if (eventInitDict !== undefined && eventInitDict !== null) {
      this._bubbles = Boolean(eventInitDict.bubbles);
      this._cancelable = Boolean(eventInitDict.cancelable);
      this._composed = Boolean(eventInitDict.composed);
    }
  }

  /** The event type. */
  get type(): string {
    return this._type;
  }

  /** The target the event was dispatched to, or `null` before dispatch. */
  get target(): EventTarget | null {
    return this._target;
  }

  /** Legacy alias of `target`. */
  get srcElement(): EventTarget | null {
    return this._target;
  }

  /** The target whose listeners are running, or `null` outside dispatch. */
  get currentTarget(): EventTarget | null {
    return this._currentTarget;
  }

  /**
   * The event path: the current target during dispatch, otherwise empty.
   *
   * @returns The targets the event is passing through.
   */
  composedPath(): EventTarget[] {
    const current = this._currentTarget;
    return current === null ? [] : [current];
  }

  /** `NONE` outside dispatch, `AT_TARGET` during it. */
  get eventPhase(): number {
    return this._eventPhase;
  }

  /** Legacy constant `NONE` (0). */
  get NONE(): number {
    return 0;
  }

  /** Legacy constant `CAPTURING_PHASE` (1). */
  get CAPTURING_PHASE(): number {
    return 1;
  }

  /** Legacy constant `AT_TARGET` (2). */
  get AT_TARGET(): number {
    return 2;
  }

  /** Legacy constant `BUBBLING_PHASE` (3). */
  get BUBBLING_PHASE(): number {
    return 3;
  }

  /** Stop the event reaching further targets. */
  stopPropagation(): void {
    this._stopPropagation = true;
  }

  /** Legacy alias for the stop propagation flag. */
  get cancelBubble(): boolean {
    return this._stopPropagation;
  }

  set cancelBubble(value: boolean) {
    if (value) {
      this._stopPropagation = true;
    }
  }

  /** Stop the event reaching further targets and the remaining listeners on this one. */
  stopImmediatePropagation(): void {
    this._stopPropagation = true;
    this._stopImmediatePropagation = true;
  }

  /** Whether the event was created with `bubbles: true`. */
  get bubbles(): boolean {
    return this._bubbles;
  }

  /** Whether the event was created with `cancelable: true`. */
  get cancelable(): boolean {
    return this._cancelable;
  }

  /** Legacy: `false` once the event is canceled. */
  get returnValue(): boolean {
    return !this._canceled;
  }

  set returnValue(value: boolean) {
    if (!value) {
      this.#setCanceled();
    }
  }

  /** Cancel the event, if it is cancelable and not inside a passive listener. */
  preventDefault(): void {
    this.#setCanceled();
  }

  /** Whether the event was canceled. */
  get defaultPrevented(): boolean {
    return this._canceled;
  }

  /** Whether the event was created with `composed: true`. */
  get composed(): boolean {
    return this._composed;
  }

  /**
   * When the event was first dispatched, or this was first read, in milliseconds relative to the
   * time origin.
   */
  get timeStamp(): number {
    this.#timeStamp ??= relativeHighResNow();
    return this.#timeStamp;
  }

  /**
   * Legacy initializer. Does nothing during dispatch.
   *
   * @param type - The event type.
   * @param bubbles - Whether the event bubbles.
   * @param cancelable - Whether the event is cancelable.
   * @throws `TypeError` if `type` is missing.
   */
  initEvent(type: string, bubbles: boolean = false, cancelable: boolean = false): void {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'initEvent' on 'Event'");
    if (this._dispatching) {
      return;
    }
    this._initialized = true;
    this._stopPropagation = false;
    this._stopImmediatePropagation = false;
    this._canceled = false;
    this._isTrusted = false;
    this._target = null;
    this._type = String(type);
    this._bubbles = Boolean(bubbles);
    this._cancelable = Boolean(cancelable);
  }

  /** `"Event"`. */
  get [Symbol.toStringTag](): string {
    return "Event";
  }

  /** The "set the canceled flag" algorithm. */
  #setCanceled(): void {
    if (this._cancelable && !this._inPassiveListener) {
      this._canceled = true;
    }
  }
}

/** A registered listener (DOM "event listener" struct). */
class Listener {
  readonly type: string;
  readonly callback: EventListenerOrEventListenerObject;
  readonly capture: boolean;
  readonly once: boolean;
  readonly passive: boolean;
  removed: boolean = false;

  constructor(
    type: string,
    callback: EventListenerOrEventListenerObject,
    capture: boolean,
    once: boolean,
    passive: boolean,
  ) {
    this.type = type;
    this.callback = callback;
    this.capture = capture;
    this.once = once;
    this.passive = passive;
  }
}

/** The state behind one event handler attribute (HTML § 8.1.8.1). */
class HandlerSlot {
  /** The handler: a function, a non-callable object (which does nothing when invoked), or `null`. */
  value: unknown = null;
  listener: EventListener | null = null;

  constructor() {}
}

/** An object that receives events. */
export class EventTarget {
  #listeners: Listener[] = [];
  #handlers: Map<string, HandlerSlot> = new Map();

  /** Create an event target. */
  constructor() {}

  /**
   * Register `callback` for events of `type`. A callback already registered with the same type and
   * `capture` value is not added again.
   *
   * @param type - The event type.
   * @param callback - A function, an object with a `handleEvent` method, or `null` to do nothing.
   * @param options - `capture` as a boolean, or `capture`, `once`, `passive` and `signal`.
   * @throws `TypeError` if an argument is missing, `callback` is not an object, or `signal` is
   *   `null`.
   */
  addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    checkArgumentCount(
      arguments.length,
      2,
      "Failed to execute 'addEventListener' on 'EventTarget'",
    );
    checkCallback(callback, "addEventListener");
    let capture = false;
    let once = false;
    let passive = false;
    let signal: AbortSignal | null = null;
    if (typeof options === "object" && options !== null) {
      capture = Boolean(options.capture);
      once = Boolean(options.once);
      passive = Boolean(options.passive);
      if (options.signal === null) {
        throw new TypeError(
          "Failed to execute 'addEventListener': member signal is not of type 'AbortSignal'",
        );
      }
      if (options.signal !== undefined) {
        signal = options.signal;
      }
    } else {
      capture = Boolean(options);
    }

    if (signal !== null && signal.aborted) {
      return;
    }
    if (callback === null || callback === undefined) {
      return;
    }
    const eventType = String(type);
    if (this.#find(eventType, callback, capture) !== null) {
      return;
    }

    const listener = new Listener(eventType, callback, capture, once, passive);
    this.#listeners.push(listener);
    if (signal !== null) {
      signal._addAlgorithm(() => this.#removeListener(listener));
    }
    this._listenersChanged(eventType);
  }

  /**
   * Remove a listener registered with the same type, callback and `capture` value.
   *
   * @param type - The event type.
   * @param callback - The listener.
   * @param options - `capture` as a boolean, or an options object with `capture`.
   * @throws `TypeError` if an argument is missing or `callback` is not an object.
   */
  removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    checkArgumentCount(
      arguments.length,
      2,
      "Failed to execute 'removeEventListener' on 'EventTarget'",
    );
    checkCallback(callback, "removeEventListener");
    let capture = false;
    if (typeof options === "object" && options !== null) {
      capture = Boolean(options.capture);
    } else {
      capture = Boolean(options);
    }
    if (callback === null || callback === undefined) {
      return;
    }
    const listener = this.#find(String(type), callback, capture);
    if (listener !== null) {
      this.#removeListener(listener);
    }
  }

  /**
   * Dispatch `event` to this target's listeners.
   *
   * @param event - An initialized event that is not being dispatched.
   * @returns `false` if the event is cancelable and a listener canceled it, otherwise `true`.
   * @throws `InvalidStateError` if the event is already being dispatched or was not initialized.
   */
  dispatchEvent(event: Event): boolean {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'dispatchEvent' on 'EventTarget'");
    if (!(event instanceof Event)) {
      throw new TypeError("Failed to execute 'dispatchEvent': parameter 1 is not of type 'Event'");
    }
    if (event._dispatching || !event._initialized) {
      throw new DOMException(
        "The event is already being dispatched or was not initialized",
        "InvalidStateError",
      );
    }
    event._isTrusted = false;
    return this._dispatch(event);
  }

  /** `"EventTarget"`. */
  get [Symbol.toStringTag](): string {
    return "EventTarget";
  }

  /**
   * @internal The DOM "dispatch" algorithm, without resetting `isTrusted`.
   *
   * @param event - The event to dispatch.
   * @returns `false` if the event was canceled.
   */
  _dispatch(event: Event): boolean {
    void event.timeStamp;
    event._dispatching = true;
    event._target = this;
    event._currentTarget = this;
    event._eventPhase = Event.AT_TARGET;

    if (!event._stopPropagation) {
      this.#invoke(event);
    }

    event._eventPhase = Event.NONE;
    event._currentTarget = null;
    event._dispatching = false;
    event._stopPropagation = false;
    event._stopImmediatePropagation = false;
    return !event._canceled;
  }

  /**
   * The current value of the event handler attribute for `type`.
   *
   * @param type - The event type, such as `"abort"` for `onabort`.
   * @returns The handler, or `null`.
   */
  protected getEventHandler<E extends Event, T extends EventTarget>(
    type: string,
  ): EventHandler<E, T> {
    const slot = this.#handlers.get(type);
    return (slot === undefined ? null : slot.value) as EventHandler<E, T>;
  }

  /**
   * Set the event handler attribute for `type`. Any value that is not an object becomes `null`. The
   * first non-null value registers a listener, so the handler runs in the order it was first set
   * relative to other listeners. A handler that returns `false` cancels the event.
   *
   * @param type - The event type.
   * @param handler - The handler, or `null` to remove it.
   */
  protected setEventHandler<E extends Event, T extends EventTarget>(
    type: string,
    handler: EventHandler<E, T>,
  ): void {
    let slot = this.#handlers.get(type);
    if (slot === undefined) {
      slot = new HandlerSlot();
      this.#handlers.set(type, slot);
    }
    const value: unknown =
      typeof handler === "function" || (typeof handler === "object" && handler !== null)
        ? handler
        : null;
    slot.value = value;

    if (value === null) {
      const listener = slot.listener;
      if (listener !== null) {
        slot.listener = null;
        const registered = this.#find(type, listener, false);
        if (registered !== null) {
          this.#removeListener(registered);
        }
      }
      return;
    }
    if (slot.listener === null) {
      const current = slot;
      // The HTML "event handler processing algorithm": call the handler with the current target as
      // `this`, and cancel the event if it returns `false`.
      const listener = (event: Event): void => {
        const callback = current.value;
        if (typeof callback !== "function") {
          return;
        }
        const result: unknown = callback.call(this, event);
        if (result === false) {
          event.preventDefault();
        }
      };
      slot.listener = listener;
      this.#listeners.push(new Listener(type, listener, false, false, false));
      this._listenersChanged(type);
    }
  }

  /**
   * @internal Whether a listener (including an event handler) is registered for `type`.
   *
   * @param type - The event type.
   * @returns `true` if at least one listener is registered.
   */
  _hasListeners(type: string): boolean {
    for (const listener of this.#listeners) {
      if (listener.type === type) {
        return true;
      }
    }
    return false;
  }

  /**
   * @internal Called after a listener for `type` is added or removed. Does nothing here; subclasses override
   * it to track whether anything observes an event type.
   *
   * @param type - The event type.
   */
  _listenersChanged(type: string): void {
    void type;
  }

  /**
   * Run the listeners for `event`, in registration order (DOM "inner invoke"). An exception from a
   * listener is reported and does not stop the remaining listeners.
   *
   * @param event - The event being dispatched.
   */
  #invoke(event: Event): void {
    const snapshot = this.#listeners.slice();
    for (const listener of snapshot) {
      if (listener.removed || listener.type !== event._type) {
        continue;
      }
      if (listener.once) {
        this.#removeListener(listener);
      }
      if (listener.passive) {
        event._inPassiveListener = true;
      }
      try {
        this.#callListener(listener.callback, event);
      } catch (e) {
        reportException(e);
      }
      event._inPassiveListener = false;
      if (event._stopImmediatePropagation) {
        break;
      }
    }
  }

  /**
   * Call a listener (WebIDL "call a user object's operation"): a function is called with the
   * current target as `this`; otherwise its `handleEvent` method is looked up on each call and
   * called with the object as `this`.
   *
   * @param callback - The listener.
   * @param event - The event.
   * @throws `TypeError` if `callback` is an object without a callable `handleEvent`, or whatever the
   *   listener throws.
   */
  #callListener(callback: EventListenerOrEventListenerObject, event: Event): void {
    if (typeof callback === "function") {
      callback.call(this, event);
      return;
    }
    const handleEvent: unknown = callback.handleEvent;
    if (typeof handleEvent !== "function") {
      throw new TypeError("The listener's handleEvent property is not callable");
    }
    handleEvent.call(callback, event);
  }

  /**
   * Find a registered listener by its identity.
   *
   * @param type - The event type.
   * @param callback - The callback.
   * @param capture - The capture flag.
   * @returns The listener, or `null`.
   */
  #find(
    type: string,
    callback: EventListenerOrEventListenerObject,
    capture: boolean,
  ): Listener | null {
    for (const listener of this.#listeners) {
      if (
        listener.type === type &&
        listener.callback === callback &&
        listener.capture === capture
      ) {
        return listener;
      }
    }
    return null;
  }

  /**
   * Remove a listener and mark it removed, so an in-progress dispatch skips it.
   *
   * @param listener - The listener.
   */
  #removeListener(listener: Listener): void {
    if (listener.removed) {
      return;
    }
    listener.removed = true;
    const index = this.#listeners.indexOf(listener);
    if (index >= 0) {
      this.#listeners.splice(index, 1);
    }
    this._listenersChanged(listener.type);
  }
}

/**
 * Check a listener argument as the WebIDL conversion to `EventListener?` does.
 *
 * @param callback - The value passed.
 * @param method - The method name, for the message.
 * @throws `TypeError` if `callback` is neither `null`, `undefined` nor an object.
 */
function checkCallback(callback: unknown, method: string): void {
  if (callback === null || callback === undefined) {
    return;
  }
  if (typeof callback === "function" || typeof callback === "object") {
    return;
  }
  throw new TypeError(
    `Failed to execute '${method}' on 'EventTarget': parameter 2 is not of type 'Object'`,
  );
}

/** `CustomEventInit` dictionary. */
export interface CustomEventInit<T = unknown> extends EventInit {
  detail?: T;
}

/** An event carrying application data in `detail`. */
export class CustomEvent<T = unknown> extends Event {
  #detailValue: unknown;

  /**
   * Create a custom event.
   *
   * @param type - The event type.
   * @param eventInitDict - `EventInit` members and `detail` (default `null`).
   * @throws `TypeError` if `type` is missing.
   */
  constructor(type: string, eventInitDict?: CustomEventInit<T>) {
    checkArgumentCount(arguments.length, 1, "Failed to construct 'CustomEvent'");
    super(type, eventInitDict);
    this.#detailValue = null;
    if (
      eventInitDict !== undefined &&
      eventInitDict !== null &&
      eventInitDict.detail !== undefined
    ) {
      this.#detailValue = eventInitDict.detail;
    }
  }

  /** The data given at construction, or `null`. */
  get detail(): T {
    return this.#detailValue as T;
  }

  /**
   * Legacy initializer. Does nothing during dispatch.
   *
   * @param type - The event type.
   * @param bubbles - Whether the event bubbles.
   * @param cancelable - Whether the event is cancelable.
   * @param detail - The data.
   * @throws `TypeError` if `type` is missing.
   */
  initCustomEvent(
    type: string,
    bubbles: boolean = false,
    cancelable: boolean = false,
    detail: T | null = null,
  ): void {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'initCustomEvent' on 'CustomEvent'");
    if (this._dispatching) {
      return;
    }
    this.initEvent(type, bubbles, cancelable);
    this.#detailValue = detail;
  }

  /** `"CustomEvent"`. */
  override get [Symbol.toStringTag](): string {
    return "CustomEvent";
  }
}

/** `ErrorEventInit` dictionary. */
export interface ErrorEventInit extends EventInit {
  message?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  error?: unknown;
}

/** An event describing an error, as fired by `reportError()`. */
export class ErrorEvent extends Event {
  readonly #messageValue: string;
  readonly #filenameValue: string;
  readonly #linenoValue: number;
  readonly #colnoValue: number;
  readonly #errorValue: unknown;

  /**
   * Create an error event.
   *
   * @param type - The event type, usually `"error"`.
   * @param eventInitDict - `EventInit` members and the error details.
   * @throws `TypeError` if `type` is missing.
   */
  constructor(type: string, eventInitDict?: ErrorEventInit) {
    checkArgumentCount(arguments.length, 1, "Failed to construct 'ErrorEvent'");
    super(type, eventInitDict);
    let message = "";
    let filename = "";
    let lineno = 0;
    let colno = 0;
    let error: unknown = undefined;
    if (eventInitDict !== undefined && eventInitDict !== null) {
      if (eventInitDict.message !== undefined) {
        message = String(eventInitDict.message);
      }
      if (eventInitDict.filename !== undefined) {
        filename = String(eventInitDict.filename);
      }
      if (eventInitDict.lineno !== undefined) {
        lineno = Number(eventInitDict.lineno) >>> 0;
      }
      if (eventInitDict.colno !== undefined) {
        colno = Number(eventInitDict.colno) >>> 0;
      }
      error = eventInitDict.error;
    }
    this.#messageValue = message;
    this.#filenameValue = filename;
    this.#linenoValue = lineno;
    this.#colnoValue = colno;
    this.#errorValue = error;
  }

  /** The error message. */
  get message(): string {
    return this.#messageValue;
  }

  /** The script URL the error came from, or the empty string. */
  get filename(): string {
    return this.#filenameValue;
  }

  /** The line number, or 0. */
  get lineno(): number {
    return this.#linenoValue;
  }

  /** The column number, or 0. */
  get colno(): number {
    return this.#colnoValue;
  }

  /** The error value: any value, not necessarily an `Error`. */
  get error(): unknown {
    return this.#errorValue;
  }

  /** `"ErrorEvent"`. */
  override get [Symbol.toStringTag](): string {
    return "ErrorEvent";
  }
}

/** `PromiseRejectionEventInit` dictionary. */
export interface PromiseRejectionEventInit extends EventInit {
  promise: Promise<unknown>;
  reason?: unknown;
}

/** An event about a rejected promise. Defined for completeness; nothing here fires it. */
export class PromiseRejectionEvent extends Event {
  readonly #promiseValue: Promise<unknown>;
  readonly #reasonValue: unknown;

  /**
   * Create a promise rejection event.
   *
   * @param type - `"unhandledrejection"` or `"rejectionhandled"`.
   * @param eventInitDict - `EventInit` members, the promise and the rejection reason.
   * @throws `TypeError` if an argument is missing or `promise` is not an object.
   */
  constructor(type: string, eventInitDict: PromiseRejectionEventInit) {
    checkArgumentCount(arguments.length, 2, "Failed to construct 'PromiseRejectionEvent'");
    super(type, eventInitDict);
    const promise: unknown =
      eventInitDict === undefined || eventInitDict === null ? undefined : eventInitDict.promise;
    if ((typeof promise !== "object" && typeof promise !== "function") || promise === null) {
      throw new TypeError(
        "Failed to construct 'PromiseRejectionEvent': member promise is required and must be an object",
      );
    }
    this.#promiseValue = eventInitDict.promise;
    this.#reasonValue = eventInitDict.reason;
  }

  /** The promise that was rejected. */
  get promise(): Promise<unknown> {
    return this.#promiseValue;
  }

  /** The rejection reason: any value. */
  get reason(): unknown {
    return this.#reasonValue;
  }

  /** `"PromiseRejectionEvent"`. */
  override get [Symbol.toStringTag](): string {
    return "PromiseRejectionEvent";
  }
}

/** The events the error target fires, keyed by type. */
export interface ErrorTargetEventMap {
  error: ErrorEvent;
}

/** The error target: an `EventTarget` whose `error` listeners receive an `ErrorEvent`. */
export interface ErrorTarget extends EventTarget {
  addEventListener<K extends keyof ErrorTargetEventMap>(
    type: K,
    listener: (this: ErrorTarget, event: ErrorTargetEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof ErrorTargetEventMap>(
    type: K,
    listener: (this: ErrorTarget, event: ErrorTargetEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
}

let errorTargetInstance: ErrorTarget | null = null;
let reporting = false;

/**
 * The target that receives an `error` `ErrorEvent` for every reported exception, standing in for
 * the global object's `error` event. Created on first use.
 *
 * @returns The error target.
 */
export function getErrorTarget(): ErrorTarget {
  if (errorTargetInstance === null) {
    errorTargetInstance = new EventTarget();
  }
  return errorTargetInstance;
}

/**
 * The message of an `ErrorEvent` for an exception: an `Error`'s `message`, otherwise the value
 * converted to a string (or the empty string if either throws).
 *
 * @param exception - The exception.
 * @returns The message.
 */
function exceptionMessage(exception: unknown): string {
  try {
    return exception instanceof Error ? exception.message : String(exception);
  } catch {
    return "";
  }
}

/**
 * Write an uncaught exception to the console's error output. Never throws, whatever the exception:
 * an error raised here would escape from the dispatch or the timer that reports it.
 *
 * @param exception - The exception: an `Error` or any other value.
 */
function writeUncaught(exception: unknown): void {
  let text: string;
  try {
    text = exception instanceof Error ? describeError(exception) : String(exception);
  } catch {
    text = "exception that can't be converted to a string";
  }
  writeLine("stderr", "Uncaught " + text);
}

/**
 * The HTML "report an exception" algorithm: fire a cancelable `error` event at the error target,
 * then, unless a listener canceled it, write the exception to the console's error output. An
 * exception thrown while an `error` event is being handled is written out without another event.
 *
 * @param exception - The exception: any value.
 */
export function reportException(exception: unknown): void {
  if (reporting) {
    writeUncaught(exception);
    return;
  }
  const event = new ErrorEvent("error", {
    message: exceptionMessage(exception),
    error: exception,
    cancelable: true,
  });
  event._isTrusted = true;
  reporting = true;
  let notCanceled = true;
  try {
    notCanceled = getErrorTarget()._dispatch(event);
  } finally {
    reporting = false;
  }
  if (notCanceled) {
    writeUncaught(exception);
  }
}
