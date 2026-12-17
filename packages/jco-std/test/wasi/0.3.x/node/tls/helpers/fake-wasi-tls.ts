/**
 * In-memory stand-ins for component-model byte streams and the wasi:tls connector.
 *
 * The fake host "encrypts" by XOR-ing every byte with KEY, so tests can tell records on the
 * transport apart from cleartext while still decoding them. Like a real host, it writes a
 * handshake record before `connect` settles and a close_notify record when cleartext ends.
 */
import type {
  ByteStreamReadable,
  WasiTlsClient,
  WasiTlsConnector,
  WasiTlsError,
  WasiTlsResultFuture,
} from "../../../../../../src/wasi/0.3.x/node/tls/impl/wasi-tls.js";

export const KEY = 0x5a;

/** The record the fake host sends first, which the handshake waits to see taken. */
export const HELLO = Uint8Array.of(0x16, 0x16);

/** The record the fake host sends after the cleartext stream ends. */
export const CLOSE_NOTIFY = Uint8Array.of(0x15, 0x15);

export function xor(bytes: Uint8Array): Uint8Array {
  return bytes.map((byte) => byte ^ KEY);
}

/** Counts handles so tests can check that every one is released. */
export class HandleTracker {
  open = new Set<object>();
  doubleDrops = 0;

  track<T extends object>(handle: T): T {
    this.open.add(handle);
    return handle;
  }

  drop(handle: object): void {
    if (!this.open.delete(handle)) {
      this.doubleDrops++;
    }
  }
}

interface ByteStreamWriter {
  writeAll(data: Uint8Array): Promise<number>;
  /** Settles once the reader has taken every chunk written so far. */
  drained(): Promise<void>;
  drop(): void;
}

/** A `stream<u8>` pair: writes are delivered in order, and dropping the writer ends the reader. */
function createByteStream(tracker: HandleTracker): {
  readable: ByteStreamReadable;
  writable: ByteStreamWriter;
} {
  const chunks: Uint8Array[] = [];
  let ended = false;
  let waiting: ((result: IteratorResult<Uint8Array>) => void) | undefined;
  const drainWaiters: (() => void)[] = [];

  const deliver = () => {
    if (!waiting) {
      return;
    }
    const resolve = waiting;
    if (chunks.length) {
      waiting = undefined;
      resolve({ done: false, value: chunks.shift()! });
      if (!chunks.length) {
        for (const drained of drainWaiters.splice(0)) {
          drained();
        }
      }
    } else if (ended) {
      waiting = undefined;
      resolve({ done: true, value: undefined });
    }
  };

  const readable: ByteStreamReadable = tracker.track({
    next() {
      if (waiting) {
        throw new Error("concurrent stream reads");
      }
      return new Promise<IteratorResult<Uint8Array>>((resolve) => {
        waiting = resolve;
        deliver();
      });
    },
    cancelRead() {
      const resolve = waiting;
      waiting = undefined;
      resolve?.({ done: true, value: undefined });
    },
    drop() {
      tracker.drop(readable);
    },
  });

  const writable: ByteStreamWriter = tracker.track({
    async writeAll(data: Uint8Array) {
      if (ended) {
        throw new Error("write after end");
      }
      chunks.push(new Uint8Array(data));
      deliver();
      return data.length;
    },
    drained() {
      return chunks.length
        ? new Promise((resolve) => drainWaiters.push(resolve))
        : Promise.resolve();
    },
    drop() {
      tracker.drop(writable);
      ended = true;
      deliver();
    },
  });

  return { readable, writable };
}

export class FakeError implements WasiTlsError {
  disposed = false;
  constructor(private readonly message: string) {}
  toDebugString(): string {
    return this.message;
  }
  [Symbol.dispose](): void {
    this.disposed = true;
  }
}

export interface FakeHost {
  client: WasiTlsClient;
  tracker: HandleTracker;
  connectors: number;
  serverNames: string[];
  /** Makes the next handshake fail with this host error. */
  failHandshake?: FakeError;
  /** Holds the handshake open until it resolves. */
  handshakeGate?: Promise<void>;
}

function future(
  tracker: HandleTracker,
  value: Promise<{ tag: "ok" } | { tag: "err"; val: WasiTlsError }>,
) {
  const handle: WasiTlsResultFuture = tracker.track({
    read: () => value,
    drop() {
      tracker.drop(handle);
    },
  });
  return handle;
}

/**
 * XORs every chunk from `input` into a new stream, pulling one chunk at a time as the runtime
 * lowers an iterable argument. The input counts as an open handle until it ends.
 */
function transform(
  tracker: HandleTracker,
  input: AsyncIterable<Uint8Array>,
  records: { first?: Uint8Array; last?: Uint8Array } = {},
) {
  const output = createByteStream(tracker);
  const iterator = tracker.track(input[Symbol.asyncIterator]());
  if (records.first) {
    void output.writable.writeAll(records.first);
  }
  const done = (async () => {
    for (;;) {
      const result = await iterator.next();
      if (result.done) {
        break;
      }
      await output.writable.writeAll(xor(result.value));
    }
    tracker.drop(iterator);
    if (records.last) {
      await output.writable.writeAll(records.last);
    }
    output.writable.drop();
    return { tag: "ok" as const };
  })();
  const handles = [output.readable, future(tracker, done)] as [
    ByteStreamReadable,
    WasiTlsResultFuture,
  ];
  return { handles, drained: () => output.writable.drained() };
}

const handshakes = new WeakMap<WasiTlsConnector, () => Promise<void>>();

export function createFakeHost(): FakeHost {
  const tracker = new HandleTracker();
  const host: FakeHost = {
    tracker,
    connectors: 0,
    serverNames: [],
    client: {
      Connector: class implements WasiTlsConnector {
        static async connect(connector: WasiTlsConnector, serverName: string): Promise<void> {
          host.serverNames.push(serverName);
          // The handshake needs I/O: it cannot finish before its first record is taken.
          await handshakes.get(connector)?.();
          await host.handshakeGate;
          if (host.failHandshake) {
            // How the component runtime rejects an `err` result.
            throw Object.assign(new Error("[object Object] (see error.payload)"), {
              payload: host.failHandshake,
            });
          }
        }
        constructor() {
          host.connectors++;
        }
        send(cleartext: AsyncIterable<Uint8Array>) {
          const { handles, drained } = transform(tracker, cleartext, {
            first: HELLO,
            last: CLOSE_NOTIFY,
          });
          handshakes.set(this, drained);
          return handles;
        }
        receive(ciphertext: AsyncIterable<Uint8Array>) {
          return transform(tracker, ciphertext).handles;
        }
      },
    },
  };
  return host;
}
