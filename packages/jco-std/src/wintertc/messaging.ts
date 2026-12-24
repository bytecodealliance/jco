/**
 * `MessageChannel`, `MessagePort` and `MessageEvent` (HTML § 9.4, § 9.2), within one component.
 *
 * Messages are copied with the engine's global `structuredClone`. Each port has a message queue,
 * enabled by `start()` or by setting `onmessage`; each message is delivered as its own task (a
 * zero-length wait on `wasi:clocks/monotonic-clock`).
 *
 * Spec deviations:
 * - Where the engine has no `structuredClone` (componentize-qjs has none), `postMessage()` throws
 *   a `DataCloneError` `DOMException`.
 * - Ports can't be transferred: `transfer` lists only `ArrayBuffer`s, and `MessageEvent.ports` is
 *   always empty for delivered messages.
 * - Serialization and deserialization are one `structuredClone` call made by `postMessage`, so a
 *   value that can't be cloned throws `DataCloneError` from `postMessage` and `messageerror` is
 *   never fired. `onmessageerror` exists for completeness.
 * - `MessageEvent.source` is always `null` for delivered messages and `origin` is the empty string.
 * - Each message is delivered in its own host wait, as HTML delivers each in its own task, so promise
 *   jobs queued before it run first. A host wait lasts at least 1 ms (see
 *   `internal/monotonic-clock.ts`), so a port delivers at most about one message per millisecond.
 * - `Symbol.toStringTag` is an accessor on each prototype rather than a data property.
 */
import { sleep } from "./internal/monotonic-clock.js";
import { engineStructuredClone } from "./internal/structured-clone.js";
import { DOMException } from "./dom-exception.js";
import { Event, EventTarget } from "./events.js";
import type {
  AddEventListenerOptions,
  EventHandler,
  EventInit,
  EventListenerOptions,
  EventListenerOrEventListenerObject,
} from "./events.js";
import { checkArgumentCount, toDOMString } from "./internal/webidl.js";

/** `MessageEventInit` dictionary. */
export interface MessageEventInit<T = unknown> extends EventInit {
  data?: T;
  origin?: string;
  lastEventId?: string;
  source?: MessagePort | null;
  ports?: Iterable<MessagePort>;
}

/**
 * Convert a `sequence<MessagePort>` argument.
 *
 * @param ports - Any iterable of ports.
 * @param context - The operation, for the message.
 * @returns A frozen array of the ports.
 * @throws `TypeError` if an element is not a `MessagePort`.
 */
function frozenPorts(ports: Iterable<MessagePort>, context: string): readonly MessagePort[] {
  const list: MessagePort[] = [];
  for (const port of ports) {
    if (!(port instanceof MessagePort)) {
      throw new TypeError(`${context}: element is not of type 'MessagePort'`);
    }
    list.push(port);
  }
  return Object.freeze(list);
}

/** An event carrying a message. The message is any value; `T` only types `data`. */
export class MessageEvent<T = unknown> extends Event {
  /** @internal The message. Set directly for delivered messages, where `undefined` stays `undefined`. */
  _data: unknown = null;
  #originValue: string = "";
  #lastEventIdValue: string = "";
  #sourceValue: MessagePort | null = null;
  #portsValue: readonly MessagePort[] = Object.freeze([]);

  /**
   * Create a message event.
   *
   * @param type - The event type, usually `"message"`.
   * @param eventInitDict - `EventInit` members and the message details.
   * @throws `TypeError` if `type` is missing, or `source` or an element of `ports` is not a
   *   `MessagePort`.
   */
  constructor(type: string, eventInitDict?: MessageEventInit<T>) {
    checkArgumentCount(arguments.length, 1, "Failed to construct 'MessageEvent'");
    super(type, eventInitDict);
    if (eventInitDict !== undefined && eventInitDict !== null) {
      if (eventInitDict.data !== undefined) {
        this._data = eventInitDict.data;
      }
      if (eventInitDict.origin !== undefined) {
        this.#originValue = toDOMString(eventInitDict.origin);
      }
      if (eventInitDict.lastEventId !== undefined) {
        this.#lastEventIdValue = toDOMString(eventInitDict.lastEventId);
      }
      if (eventInitDict.source !== undefined && eventInitDict.source !== null) {
        if (!(eventInitDict.source instanceof MessagePort)) {
          throw new TypeError(
            "Failed to construct 'MessageEvent': The provided value is not of type 'MessagePort'",
          );
        }
        this.#sourceValue = eventInitDict.source;
      }
      if (eventInitDict.ports !== undefined) {
        this.#portsValue = frozenPorts(eventInitDict.ports, "Failed to construct 'MessageEvent'");
      }
    }
  }

  /** The message: any value; `null` if none was given. */
  get data(): T {
    return this._data as T;
  }

  /** The origin of the message; the empty string within a component. */
  get origin(): string {
    return this.#originValue;
  }

  /** The last event ID (server-sent events); the empty string here. */
  get lastEventId(): string {
    return this.#lastEventIdValue;
  }

  /** The source port given at construction, or `null`. */
  get source(): MessagePort | null {
    return this.#sourceValue;
  }

  /** The ports given at construction, as the same frozen array on every read; empty for delivered messages. */
  get ports(): readonly MessagePort[] {
    return this.#portsValue;
  }

  /**
   * Legacy initializer. Does nothing during dispatch.
   *
   * @param type - The event type.
   * @param bubbles - Whether the event bubbles.
   * @param cancelable - Whether the event is cancelable.
   * @param data - The message.
   * @param origin - The origin.
   * @param lastEventId - The last event ID.
   * @param source - The source port.
   * @param ports - The ports.
   * @throws `TypeError` if `type` is missing or an element of `ports` is not a `MessagePort`.
   */
  initMessageEvent(
    type: string,
    bubbles: boolean = false,
    cancelable: boolean = false,
    data: unknown = null,
    origin: string = "",
    lastEventId: string = "",
    source: MessagePort | null = null,
    ports: Iterable<MessagePort> = [],
  ): void {
    checkArgumentCount(
      arguments.length,
      1,
      "Failed to execute 'initMessageEvent' on 'MessageEvent'",
    );
    if (this._dispatching) {
      return;
    }
    const portList = frozenPorts(ports, "Failed to execute 'initMessageEvent' on 'MessageEvent'");
    this.initEvent(type, bubbles, cancelable);
    this._data = data;
    this.#originValue = toDOMString(origin);
    this.#lastEventIdValue = toDOMString(lastEventId);
    this.#sourceValue = source;
    this.#portsValue = portList;
  }

  /** `"MessageEvent"`. */
  override get [Symbol.toStringTag](): string {
    return "MessageEvent";
  }
}

/** `StructuredSerializeOptions` dictionary, restricted to transferring `ArrayBuffer`s. */
export interface StructuredSerializeOptions {
  transfer?: Iterable<ArrayBuffer>;
}

/** The events a `MessagePort` fires, keyed by type. */
export interface MessagePortEventMap {
  message: MessageEvent;
  messageerror: MessageEvent;
}

/** Set while `MessageChannel` creates its ports, so the constructor can refuse direct construction. */
let constructing = false;

/**
 * Whether a value is iterable (has a `Symbol.iterator` method), which tells a transfer list apart
 * from a `StructuredSerializeOptions` dictionary in `postMessage`'s overloads.
 *
 * @param value - The value.
 * @returns `true` if it is iterable.
 */
function isIterable(value: unknown): value is Iterable<unknown> {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return false;
  }
  return typeof (value as Partial<Iterable<unknown>>)[Symbol.iterator] === "function";
}

/** The port's `addEventListener` and `removeEventListener`, typed by `MessagePortEventMap`. */
// Only method signatures are merged, and `EventTarget` implements them, as in lib.dom.d.ts.
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging
export interface MessagePort {
  addEventListener<K extends keyof MessagePortEventMap>(
    type: K,
    listener: (this: MessagePort, event: MessagePortEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof MessagePortEventMap>(
    type: K,
    listener: (this: MessagePort, event: MessagePortEventMap[K]) => unknown,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
}

/** One end of a `MessageChannel`. */
export class MessagePort extends EventTarget {
  #entangled: MessagePort | null = null;
  readonly #queue: unknown[] = [];
  #enabled: boolean = false;
  #closed: boolean = false;
  #taskScheduled: boolean = false;

  /**
   * Ports are created by `MessageChannel`.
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
   * Send a copy of `message` to the entangled port.
   *
   * @param message - The message, any value; copied with `structuredClone`.
   * @param transfer - `ArrayBuffer`s to transfer instead of copy, as an iterable or `{ transfer }`.
   * @throws `TypeError` if `message` is missing. `DataCloneError` `DOMException` if the message
   *   can't be cloned or a buffer can't be transferred.
   */
  postMessage(
    message: unknown,
    transfer?: Iterable<ArrayBuffer> | StructuredSerializeOptions,
  ): void {
    checkArgumentCount(arguments.length, 1, "Failed to execute 'postMessage' on 'MessagePort'");
    const transferList: ArrayBuffer[] = [];
    for (const item of transferListOf(transfer)) {
      if (!(item instanceof ArrayBuffer)) {
        throw new DOMException("Only ArrayBuffers can be transferred", "DataCloneError");
      }
      transferList.push(item);
    }

    const target = this.#entangled;
    const clone = engineStructuredClone();
    if (clone === null) {
      throw new DOMException(
        "Messages can't be cloned: this engine has no structuredClone",
        "DataCloneError",
      );
    }
    let copy: unknown;
    try {
      copy = clone(message, { transfer: transferList });
    } catch (e) {
      // The engine throws its own `DataCloneError` (some engines as a plain `Error` whose message
      // starts with the name); rethrow it as this module's. Anything else (such as an exception
      // from a getter) propagates unchanged.
      if (
        e instanceof Error &&
        !(e instanceof DOMException) &&
        (e.name === "DataCloneError" || e.message.startsWith("DataCloneError"))
      ) {
        throw new DOMException(e.message, "DataCloneError");
      }
      throw e;
    }
    if (target === null) {
      return;
    }
    target.#enqueue(copy);
  }

  /** Start delivering queued messages. */
  start(): void {
    if (this.#enabled) {
      return;
    }
    this.#enabled = true;
    this.#scheduleDelivery();
  }

  /** Disentangle this port; no further messages are sent or delivered. */
  close(): void {
    this.#closed = true;
    const other = this.#entangled;
    if (other === null) {
      return;
    }
    this.#entangled = null;
    other.#entangled = null;
  }

  /** Handler for `message` events. Setting it also calls `start()`. */
  get onmessage(): EventHandler<MessageEvent, MessagePort> {
    return this.getEventHandler<MessageEvent, MessagePort>("message");
  }

  set onmessage(handler: EventHandler<MessageEvent, MessagePort>) {
    this.setEventHandler<MessageEvent, MessagePort>("message", handler);
    this.start();
  }

  /** Handler for `messageerror` events (never fired; see the module documentation). */
  get onmessageerror(): EventHandler<MessageEvent, MessagePort> {
    return this.getEventHandler<MessageEvent, MessagePort>("messageerror");
  }

  set onmessageerror(handler: EventHandler<MessageEvent, MessagePort>) {
    this.setEventHandler<MessageEvent, MessagePort>("messageerror", handler);
  }

  /** `"MessagePort"`. */
  override get [Symbol.toStringTag](): string {
    return "MessagePort";
  }

  /**
   * @internal Create two entangled ports.
   *
   * @returns The ports.
   */
  static _createEntangledPair(): [MessagePort, MessagePort] {
    constructing = true;
    let first: MessagePort;
    let second: MessagePort;
    try {
      first = new MessagePort();
      second = new MessagePort();
    } finally {
      constructing = false;
    }
    first.#entangled = second;
    second.#entangled = first;
    return [first, second];
  }

  /**
   * Add a cloned message to this port's queue.
   *
   * @param message - The copy to deliver.
   */
  #enqueue(message: unknown): void {
    if (this.#closed) {
      return;
    }
    this.#queue.push(message);
    this.#scheduleDelivery();
  }

  /** Queue a task to deliver the next message, if the queue is enabled and not empty. */
  #scheduleDelivery(): void {
    if (this.#taskScheduled || !this.#enabled || this.#closed || this.#queue.length === 0) {
      return;
    }
    this.#taskScheduled = true;
    sleep(0).then(() => this.#deliverOne());
  }

  /** The task: dispatch one `message` event, then schedule the next. */
  #deliverOne(): void {
    this.#taskScheduled = false;
    if (!this.#enabled || this.#closed || this.#queue.length === 0) {
      return;
    }
    const data = this.#queue.shift();
    const event = new MessageEvent("message");
    event._data = data;
    event._isTrusted = true;
    this._dispatch(event);
    this.#scheduleDelivery();
  }
}

/**
 * The transfer list of `postMessage`'s second argument: an iterable is the list itself; anything
 * else is a `StructuredSerializeOptions` dictionary whose `transfer` member is the list.
 *
 * @param transfer - The argument.
 * @returns The items to transfer.
 * @throws `TypeError` if the argument is neither, or `transfer` is not iterable.
 */
function transferListOf(
  transfer: Iterable<ArrayBuffer> | StructuredSerializeOptions | undefined,
): unknown[] {
  if (transfer === undefined || transfer === null) {
    return [];
  }
  if (isIterable(transfer)) {
    return Array.from(transfer);
  }
  if (typeof transfer !== "object" && typeof transfer !== "function") {
    throw new TypeError(
      "Failed to execute 'postMessage' on 'MessagePort': parameter 2 is not an object",
    );
  }
  const list: unknown = transfer.transfer;
  if (list === undefined) {
    return [];
  }
  if (!isIterable(list)) {
    throw new TypeError(
      "Failed to execute 'postMessage' on 'MessagePort': transfer is not iterable",
    );
  }
  return Array.from(list);
}

/** A pair of entangled ports. */
export class MessageChannel {
  readonly #first: MessagePort;
  readonly #second: MessagePort;

  /** Create a channel with two entangled ports. */
  constructor() {
    const ports = MessagePort._createEntangledPair();
    this.#first = ports[0];
    this.#second = ports[1];
  }

  /** The first port. */
  get port1(): MessagePort {
    return this.#first;
  }

  /** The second port. */
  get port2(): MessagePort {
    return this.#second;
  }

  /** `"MessageChannel"`. */
  get [Symbol.toStringTag](): string {
    return "MessageChannel";
  }
}
