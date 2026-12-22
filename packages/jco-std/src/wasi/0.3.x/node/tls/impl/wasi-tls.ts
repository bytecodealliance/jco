/**
 * The `node:tls` capability implemented inside the component over
 * `wasi:tls/client@0.3.0-draft`, for the shared `createTls` core.
 *
 * The host's `connector` is a pair of byte-stream transforms: `send` encrypts a cleartext stream
 * into TLS records, and `receive` decrypts TLS records into cleartext. It performs no I/O of its
 * own, so this module copies records between the transforms and a transport: the socket the
 * caller passed to `tls.connect({ socket })`, as PostgreSQL clients use after `SSLRequest`, or
 * one opened through `node:net`.
 *
 * Trust, client identity and protocol settings are host policy in `wasi:tls`. Options that would
 * change them are rejected rather than ignored, so a connection never silently uses weaker or
 * different verification than the caller asked for.
 */
import { codedError, type ErrorCode } from "../../../../0.2.x/node/24.x.x/errors/core.js";
import { unsupported as unsupportedTls } from "../../../../0.2.x/node/24.x.x/tls/errors.js";
import { decode, encode } from "../../../../0.2.x/node/24.x.x/tls/wire.js";
import { nextTick } from "../../../../0.2.x/node/24.x.x/stream/scheduler.js";
import { TLS_DEFAULTS } from "../../../../0.2.x/node/24.x.x/tls/defaults.js";
import type {
  Query,
  SocketOperation,
  TlsEventDispatch,
  TlsHost,
  TlsTransportHost,
} from "../../../../0.2.x/node/24.x.x/tls/host-types.js";
import type { ConnectionOptions, SocketState } from "../../../../0.2.x/node/24.x.x/tls/types.js";
import type { WasiTlsError } from "../../../../0.2.x/node/24.x.x/http/impl/wasi-sockets/tls.js";

export type { WasiTlsError };

/** A `stream<u8>` readable end, as the component runtime exposes it. */
export interface ByteStreamReadable {
  next(): Promise<IteratorResult<Uint8Array>>;
  cancelRead?(): unknown;
  drop(): void;
}

/** A `future<result<_, error>>` readable end. */
export interface WasiTlsResultFuture {
  read(): Promise<{ tag: "ok"; val?: undefined } | { tag: "err"; val: WasiTlsError }>;
  cancelRead?(): unknown;
  drop(): void;
}

/** The `wasi:tls` `connector` resource. */
export interface WasiTlsConnector {
  /** `stream<u8>` parameters take an async iterable, which the runtime lowers to a stream. */
  send(cleartext: AsyncIterable<Uint8Array>): [ByteStreamReadable, WasiTlsResultFuture];
  receive(ciphertext: AsyncIterable<Uint8Array>): [ByteStreamReadable, WasiTlsResultFuture];
}

/** The `wasi:tls/client@0.3.0-draft` interface. */
export interface WasiTlsClient {
  Connector: {
    new (): WasiTlsConnector;
    /**
     * Resolves on a completed handshake. Otherwise it rejects with an `Error` whose `payload` is
     * the `error` resource, as the component runtime reports an `err` result.
     */
    connect(connector: WasiTlsConnector, serverName: string): Promise<void>;
  };
}

/** The parts of a `node:net` socket the connection uses. */
export interface TransportSocket {
  readonly destroyed: boolean;
  readonly writable: boolean;
  readonly writableEnded: boolean;
  readonly readableEnded: boolean;
  /** The host name it connected to, which `node:net` records and Node verifies by default. */
  readonly _host?: string | null;
  write(chunk: Uint8Array): boolean;
  end(): void;
  destroy(): void;
  pause(): void;
  resume(): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
  once(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
}

/** The `net.connect` options `tls.connect` forwards when it opens the transport itself. */
export interface TransportOptions {
  host: string;
  port: number;
  allowHalfOpen?: boolean;
  family?: number;
  localAddress?: string;
  localPort?: number;
  timeout?: number;
}

/** What the implementation takes from the component's imports. */
export interface WasiTlsClientProvider {
  client: WasiTlsClient;
  /** Opens the transport when the caller supplies no `socket`, e.g. `net.connect`. */
  connectTransport(options: TransportOptions): TransportSocket;
}

/** The `jco:node/tls` capability for the shared core, which takes its events back. */
export interface WasiTlsImplementation extends TlsHost, TlsTransportHost {
  attachDispatch(dispatch: TlsEventDispatch): void;
}

const ERR_JCO_WASI_TLS = "ERR_JCO_WASI_TLS" satisfies ErrorCode;

const POLICY_REASON =
  "wasi:tls@0.3.0-draft only accepts a server name; trust, verification, ALPN and other TLS settings are host policy";
const UNSENT = "TLS transport closed before the data was sent";
const CLIENT_ONLY = "wasi:tls@0.3.0-draft only provides a client";

/** Options that change verification, identity or negotiation, which wasi:tls cannot carry. */
const HOST_POLICY_OPTIONS = [
  "ca",
  "cert",
  "key",
  "pfx",
  "passphrase",
  "crl",
  "sigalgs",
  "dhparam",
  "secureProtocol",
  "secureOptions",
  "ALPNProtocols",
  "session",
  "requestOCSP",
  "enableTrace",
  "allowPartialTrustChain",
  "minDHSize",
] as const;

function unsupported(api: string, reason = POLICY_REASON): never {
  return unsupportedTls(api, reason);
}

function tlsError(message: string, cause?: unknown): Error {
  return codedError(
    new Error(message, cause === undefined ? undefined : { cause }),
    ERR_JCO_WASI_TLS,
  );
}

/** Turn a `wasi:tls` `error` resource into a Node error and release the resource. */
function fromWasiError(context: string, value: unknown): Error {
  // A rejected call carries the resource as `payload`; a future's `err` result is the resource.
  const payload = (value as { payload?: unknown } | undefined)?.payload;
  const resource = (payload ?? value) as Partial<WasiTlsError> | undefined;
  if (typeof resource?.toDebugString !== "function") {
    return value instanceof Error ? value : tlsError(`${context}: ${String(value)}`);
  }
  try {
    return tlsError(`${context}: ${resource.toDebugString()}`);
  } finally {
    resource[Symbol.dispose]?.();
  }
}

/**
 * Bytes for a `stream<u8>` parameter, handed to the host as an async iterable.
 *
 * The component runtime lowers the iterable to a stream of the parameter's own WIT type. Creating
 * the stream with `wit.Stream(wit.Stream.U8)` instead would pick one `stream<u8>` type by name, and
 * a world that also imports `wasi:http` has more than one: passing the wrong one traps.
 */
class ByteSource implements AsyncIterable<Uint8Array> {
  #queue: { chunk: Uint8Array; taken: () => void; failed: (error: Error) => void }[] = [];
  #ended = false;
  #waiting: ((result: IteratorResult<Uint8Array>) => void) | undefined;

  /** Queues `chunk`; settles once the runtime has taken it, which gives one chunk of backpressure. */
  write(chunk: Uint8Array): Promise<void> {
    if (this.#ended) {
      return Promise.reject(tlsError("TLS stream is closed"));
    }
    return new Promise((taken, failed) => {
      this.#queue.push({ chunk, taken, failed });
      this.#deliver();
    });
  }

  /** Ends the stream after the queued chunks, which the host sees as end of input. */
  end(): void {
    this.#ended = true;
    this.#deliver();
  }

  /** Ends the stream now, failing queued writes. */
  abort(): void {
    this.#ended = true;
    for (const { failed } of this.#queue.splice(0)) {
      failed(tlsError("TLS stream is closed"));
    }
    this.#deliver();
  }

  #deliver(): void {
    const waiting = this.#waiting;
    if (!waiting) {
      return;
    }
    const next = this.#queue.shift();
    if (next) {
      this.#waiting = undefined;
      next.taken();
      waiting({ done: false, value: next.chunk });
    } else if (this.#ended) {
      this.#waiting = undefined;
      waiting({ done: true, value: undefined });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => {
        if (this.#waiting) {
          return Promise.reject(tlsError("concurrent reads of a TLS input stream"));
        }
        return new Promise((resolve) => {
          this.#waiting = resolve;
          this.#deliver();
        });
      },
      // The runtime returns the iterator when the host drops the stream.
      return: () => {
        this.abort();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}

/**
 * One stream or future endpoint. The component runtime requires a pending read to be settled
 * before its handle is dropped, so `release` cancels first and drops afterwards.
 */
class Endpoint<T extends { drop(): void; cancelRead?(): unknown }> {
  #handle: T | undefined;
  #pending: Promise<unknown> | undefined;

  constructor(handle: T) {
    this.#handle = handle;
  }

  get open(): boolean {
    return this.#handle !== undefined;
  }

  /** Runs one operation on the handle, tracking it so `release` can wait for it. */
  run<R>(operation: (handle: T) => Promise<R>): Promise<R> {
    const handle = this.#handle;
    if (!handle) {
      return Promise.reject(tlsError("TLS stream is closed"));
    }
    const pending = operation(handle);
    this.#pending = pending;
    const clear = () => {
      if (this.#pending === pending) {
        this.#pending = undefined;
      }
    };
    pending.then(clear, clear);
    return pending;
  }

  /** Drops the handle now, cancelling any pending operation first. */
  release(): void {
    const handle = this.#handle;
    if (!handle) {
      return;
    }
    this.#handle = undefined;
    const pending = this.#pending;
    const drop = () => {
      try {
        handle.drop();
      } catch {
        // Already released by the runtime, e.g. after the stream ended.
      }
    };
    if (!pending) {
      drop();
      return;
    }
    try {
      handle.cancelRead?.();
    } catch {
      // The operation may finish while being cancelled.
    }
    pending.then(drop, drop);
  }
}

type Dispatch = (name: string, value?: unknown, data?: Uint8Array) => void;

/** Settles on the first of `events`. */
function until(transport: TransportSocket, events: readonly string[]): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      for (const event of events) {
        transport.off(event, done);
      }
      resolve();
    };
    for (const event of events) {
      transport.on(event, done);
    }
  });
}

/** One client connection: the host's transforms, the transport, and the pumps between them. */
class Connection {
  readonly #transport: TransportSocket;
  readonly #dispatch: Dispatch;
  readonly #cleartext = new ByteSource();
  readonly #ciphertextIn = new ByteSource();
  readonly #endpoints: Endpoint<ByteStreamReadable | WasiTlsResultFuture>[];
  readonly #detach: () => void;
  #released = false;
  #ending = false;
  /** Set once the reader has had the end of the decrypted stream. */
  #readEnded = false;
  #transportClosed = false;
  /** Set until the core asks for more decrypted data. */
  #paused = false;
  #resume: (() => void) | undefined;
  /** Settles once every TLS record the host produced, including close_notify, was written. */
  readonly #outgoingDone: Promise<void>;
  /** Settles with whether the handshake succeeded and `secureConnect` was delivered. */
  readonly #secured: Promise<boolean>;

  constructor(
    client: WasiTlsClient,
    transport: TransportSocket,
    serverName: string,
    dispatch: Dispatch,
  ) {
    this.#transport = transport;
    this.#dispatch = dispatch;

    // send and receive must exist before the handshake starts.
    const connector = new client.Connector();
    const [ciphertextOut, sendDone] = connector.send(this.#cleartext);
    const [plaintextIn, receiveDone] = connector.receive(this.#ciphertextIn);
    const outgoing = new Endpoint<ByteStreamReadable>(ciphertextOut);
    const incoming = new Endpoint<ByteStreamReadable>(plaintextIn);
    const sent = new Endpoint<WasiTlsResultFuture>(sendDone);
    const received = new Endpoint<WasiTlsResultFuture>(receiveDone);
    this.#endpoints = [outgoing, incoming, sent, received];

    this.#watch(sent, "TLS send failed");
    this.#watch(received, "TLS receive failed");
    this.#outgoingDone = this.#pumpToTransport(outgoing);
    this.#detach = this.#pumpFromTransport();
    this.#secured = client.Connector.connect(connector, serverName).then(
      () => this.#emit("secureConnect", this.state(serverName)),
      (error: unknown) => {
        const failure = fromWasiError("TLS handshake failed", error);
        this.#fail(Object.assign(failure, { syscall: "tls", hostname: serverName }));
        return false;
      },
    );
    void this.#pumpToReader(incoming);
  }

  /** The socket state the core reports; the transport supplies addresses and byte counts. */
  state(serverName?: string): SocketState {
    const transport = this.#transport as Partial<Record<keyof SocketState, unknown>>;
    const value = <T>(name: keyof SocketState) => transport[name] as T | undefined;
    return {
      authorized: true,
      ...(serverName === undefined ? {} : { servername: serverName }),
      localAddress: value("localAddress"),
      localPort: value("localPort"),
      localFamily: value("localFamily"),
      remoteAddress: value("remoteAddress"),
      remotePort: value("remotePort"),
      remoteFamily: value("remoteFamily"),
      bytesRead: value("bytesRead"),
      bytesWritten: value("bytesWritten"),
    };
  }

  get transport(): TransportSocket {
    return this.#transport;
  }

  /** Encrypts `data`; completes once the host has taken it. */
  write(data: Uint8Array): Promise<void> {
    if (this.#transport.destroyed || this.#transport.writableEnded) {
      return Promise.reject(tlsError(UNSENT));
    }
    return this.#cleartext.write(new Uint8Array(data));
  }

  /** Ends the cleartext stream; completes once close_notify has reached the transport. */
  end(): Promise<void> {
    this.#ending = true;
    this.#cleartext.end();
    return this.#outgoingDone;
  }

  /** Lets the next decrypted chunk through. */
  resume(): void {
    this.#paused = false;
    const resume = this.#resume;
    this.#resume = undefined;
    resume?.();
  }

  /** Stops everything and releases every handle; the core has finished with the socket. */
  release(): void {
    if (this.#released) {
      return;
    }
    this.#released = true;
    this.resume();
    this.#cleartext.abort();
    this.#ciphertextIn.abort();
    for (const endpoint of this.#endpoints) {
      endpoint.release();
    }
    this.#detach();
    const transport = this.#transport;
    // The transport may still fail while it closes; the socket has already reported its outcome.
    transport.on("error", () => {});
    // A clean close releases the socket only after `end` has flushed the transport, so anything
    // still open is abandoned, as Node's `destroy` abandons it. Close it after the core's own
    // error and close, which it emits on the next tick: clients such as pg also watch the
    // transport, and would report its close as an unexplained disconnect.
    if (!transport.destroyed) {
      nextTick(() => transport.destroy());
    }
  }

  /**
   * Delivers an event to the core, and reports whether it was delivered. A listener that throws
   * destroys the socket with its error, as `node:net` does.
   */
  #emit(name: string, value?: unknown, data?: Uint8Array): boolean {
    if (this.#released) {
      return false;
    }
    try {
      this.#dispatch(name, value, data);
      return true;
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  #fail(error: Error): void {
    if (!this.#released) {
      this.#dispatch("error", error);
    }
  }

  /**
   * Runs `action` once the handshake has succeeded. A failed handshake also breaks the streams,
   * and its own error is the one to report.
   */
  #afterHandshake(action: () => void): void {
    void this.#secured.then((secured) => {
      if (secured) {
        action();
      }
    });
  }

  /** Node closes the socket when its transport closes, even when it allows half-open use. */
  #closeAfterEnd(): void {
    if (this.#readEnded && this.#transportClosed) {
      // After the core has delivered the end of the stream.
      nextTick(() => this.#emit("close"));
    }
  }

  #watch(future: Endpoint<WasiTlsResultFuture>, context: string): void {
    future
      .run((handle) => handle.read())
      .then(
        (result) => {
          future.release();
          if (result.tag === "err") {
            const failure = fromWasiError(context, result.val);
            this.#afterHandshake(() => this.#fail(failure));
          }
        },
        () => future.release(),
      );
  }

  /** Copies TLS records produced by the host to the transport. */
  async #pumpToTransport(outgoing: Endpoint<ByteStreamReadable>): Promise<void> {
    const transport = this.#transport;
    try {
      while (outgoing.open) {
        const result = await outgoing.run((handle) => handle.next());
        if (result.done) {
          break;
        }
        if (transport.destroyed || transport.writableEnded) {
          // Once the socket has ended, only close_notify is left, and a peer that already closed
          // the transport needs no notice. Anything else would be data lost. The host's records
          // are opaque, so a record for `end(data)` still in the host when the transport closes
          // is dropped with close_notify; Node would have written it already.
          if (!this.#ending) {
            throw tlsError(UNSENT);
          }
          continue;
        }
        if (!transport.write(result.value) && !transport.destroyed) {
          await until(transport, ["drain", "close"]);
        }
      }
      // The host ended its output after close_notify: half-close the transport, and complete
      // `end` once it has flushed, as Node does.
      if (!this.#released && transport.writable) {
        const finished = until(transport, ["finish", "close"]);
        transport.end();
        await finished;
      }
    } catch (error) {
      const reported = (error as { code?: unknown } | undefined)?.code === ERR_JCO_WASI_TLS;
      this.#fail(reported ? (error as Error) : tlsError("TLS output failed", error));
    } finally {
      outgoing.release();
    }
  }

  /** Delivers decrypted data one chunk at a time, as the core asks for more. */
  async #pumpToReader(incoming: Endpoint<ByteStreamReadable>): Promise<void> {
    try {
      while (incoming.open) {
        const result = await incoming.run((handle) => handle.next());
        if (result.done) {
          break;
        }
        // Data a server sends first can arrive before `connect` settles; Node delivers it only
        // after `secureConnect`.
        if (!(await this.#secured)) {
          return;
        }
        this.#paused = true;
        // The core resumes during the dispatch when its buffer still has room.
        if (!this.#emit("data", undefined, result.value)) {
          return;
        }
        if (this.#paused) {
          await new Promise<void>((resolve) => {
            this.#resume = resolve;
          });
        }
      }
      // A failed handshake can end the decrypted stream before `connect` reports why. Wait for
      // it, so readers get that error instead of a bare end of stream.
      if ((await this.#secured) && this.#emit("end")) {
        this.#readEnded = true;
        this.#closeAfterEnd();
      }
    } catch (error) {
      this.#fail(tlsError("TLS input failed", error));
    } finally {
      incoming.release();
    }
  }

  /** Feeds TLS records from the transport to the host, pausing the transport per chunk. */
  #pumpFromTransport(): () => void {
    const transport = this.#transport;
    const ciphertextIn = this.#ciphertextIn;
    const proceed = () => {
      if (!this.#released) {
        transport.resume();
      }
    };
    const onData = (chunk: Uint8Array | string) => {
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      transport.pause();
      ciphertextIn.write(new Uint8Array(bytes)).then(proceed, (error) => {
        if (transport.destroyed) {
          this.#afterHandshake(() => this.#fail(tlsError("TLS input failed", error)));
        } else {
          // The host stopped reading, and reports why through `connect` or the `receive` result.
          // Drain the transport so that its end is still seen.
          proceed();
        }
      });
    };
    let ended = false;
    // Ending the ciphertext stream after the last write signals end of input to the host.
    const onEnd = () => {
      ended = true;
      ciphertextIn.end();
    };
    const onError = (error: Error) => this.#fail(error);
    const onClose = () => {
      // `readableEnded` cannot tell: a destroyed `node:net` socket reports it without an "end".
      if (!ended) {
        ciphertextIn.abort();
      }
      this.#transportClosed = true;
      this.#closeAfterEnd();
    };
    const onTimeout = () => this.#emit("timeout");
    transport.on("data", onData);
    transport.once("end", onEnd);
    transport.on("error", onError);
    transport.once("close", onClose);
    transport.on("timeout", onTimeout);
    if (transport.readableEnded) {
      onEnd();
    }
    transport.resume();
    return () => {
      transport.off("data", onData);
      transport.off("end", onEnd);
      transport.off("error", onError);
      transport.off("close", onClose);
      transport.off("timeout", onTimeout);
    };
  }
}

/** Rejects options wasi:tls cannot honour, and returns the name the host verifies. */
function serverNameFor(
  options: ConnectionOptions & Record<string, unknown>,
  transport: TransportSocket | undefined,
): string {
  for (const name of HOST_POLICY_OPTIONS) {
    if (options[name] !== undefined) {
      unsupported(`connect option ${name}`);
    }
  }
  // The core fills these in from `tls.DEFAULT_*`. Node's own defaults leave the choice to the
  // host; any other value is a policy request wasi:tls cannot carry.
  for (const [name, value] of Object.entries(TLS_DEFAULTS)) {
    if (options[name] !== undefined && options[name] !== value) {
      unsupported(`connect option ${name}`);
    }
  }
  if (options.customIdentity) {
    unsupported("connect option checkServerIdentity", "wasi:tls verifies the server on the host");
  }
  if (options.contextId !== undefined) {
    unsupported("connect option secureContext");
  }
  if (options.rejectUnauthorized === false) {
    unsupported(
      "connect option rejectUnauthorized: false",
      "wasi:tls always verifies the server against the host's trust policy",
    );
  }
  if (options.path !== undefined) {
    unsupported("connect option path", "only TCP transports are available");
  }
  // Node verifies against `servername`, then `host`, then the host `socket` connected to. wasi:tls has one name for both SNI and
  // verification, so an IP address host is passed as the name and checked by the host.
  return options.servername || options.host || transport?._host || "localhost";
}

/**
 * Implements the `jco:node/tls` capability for `createTls`. Pass the core's `dispatch` to
 * `attachDispatch` before connecting.
 */
export function createWasiTlsImplementation(
  provider: WasiTlsClientProvider,
): WasiTlsImplementation {
  const { client, connectTransport } = provider;
  const connections = new Map<number, Connection>();
  let dispatchEvent: TlsEventDispatch | undefined;

  const dispatchFor =
    (id: number): Dispatch =>
    (name, value, data) =>
      dispatchEvent?.(id, name, value, data);

  function connection(id: number): Connection {
    const found = connections.get(id);
    if (!found) {
      throw tlsError("TLS socket is closed");
    }
    return found;
  }

  function start(id: number, encoded: string, transport: TransportSocket | undefined): void {
    const options = decode(encoded) as ConnectionOptions & Record<string, unknown>;
    const serverName = serverNameFor(options, transport);
    const socket =
      transport ??
      connectTransport(
        Object.fromEntries(
          Object.entries({
            host: options.host ?? "localhost",
            port: options.port ?? 443,
            allowHalfOpen: options.allowHalfOpen,
            family: options.family,
            localAddress: options.localAddress,
            localPort: options.localPort,
            timeout: options.timeout,
          }).filter(([, value]) => value !== undefined),
        ) as unknown as TransportOptions,
      );
    connections.set(id, new Connection(client, socket, serverName, dispatchFor(id)));
  }

  /** Completes the core's write or end request `token` with the operation's outcome. */
  function complete(id: number, token: number, operation: Promise<void>): void {
    const dispatch = dispatchFor(id);
    operation.then(
      () => dispatch("write", { token }),
      (error: Error) => dispatch("write", { token, error }),
    );
  }

  const transportOperations: Partial<
    Record<SocketOperation, (transport: Record<string, unknown>, args: unknown[]) => unknown>
  > = {
    address: (transport) =>
      (transport.address as (() => unknown) | undefined)?.call(transport) ?? {},
    timeout: (transport, [timeout]) =>
      (transport.setTimeout as ((value: unknown) => void) | undefined)?.call(transport, timeout),
    "no-delay": (transport, [noDelay]) =>
      (transport.setNoDelay as ((value: unknown) => void) | undefined)?.call(transport, noDelay),
    "keep-alive": (transport, [enable, delay]) =>
      (transport.setKeepAlive as ((a: unknown, b: unknown) => void) | undefined)?.call(
        transport,
        enable,
        delay,
      ),
    ref: (transport) => (transport.ref as (() => void) | undefined)?.call(transport),
    unref: (transport) => (transport.unref as (() => void) | undefined)?.call(transport),
  };

  return {
    attachDispatch(value) {
      dispatchEvent = value;
    },
    isAvailable: () => false,
    startTls: () =>
      unsupported("startTls", "wasi:tls@0.3.0-draft does not upgrade WASI 0.2 streams"),
    query(operation: Query, args: string): string {
      if (operation === "ciphers" || operation === "compression-algorithms") {
        return encode([]);
      }
      if (operation === "ca-certificates" && (decode(args) as string[])[0] === "bundled") {
        // Trust is host policy, so the guest has no root store of its own.
        return encode([]);
      }
      return operation === "check-identity"
        ? unsupported("checkServerIdentity", "wasi:tls verifies the server name on the host")
        : unsupported("getCACertificates");
    },
    setDefaultCa: () => unsupported("setDefaultCACertificates"),
    createContext: () => unsupported("createSecureContext"),
    releaseContext: () => {},
    connect(id, options) {
      start(id, options, undefined);
    },
    connectSocket(id, options, socket) {
      start(id, options, socket as TransportSocket);
    },
    createServer: () => unsupported("createServer", CLIENT_ONLY),
    serverOperation: () => unsupported("Server", CLIENT_ONLY),
    socketOperation(id, operation, args) {
      const forward = transportOperations[operation];
      if (forward && !connections.has(id)) {
        // Node lets cleanup code adjust or inspect a socket that has already closed.
        return encode(operation === "address" ? {} : undefined);
      }
      const current = connection(id);
      const values = decode(args) as unknown[];
      switch (operation) {
        case "resume":
          current.resume();
          return encode(undefined);
        case "pause":
          return encode(undefined);
        case "state":
          return encode(current.state());
        case "protocol":
          return encode(null);
        case "session":
        case "tls-ticket":
          return encode(undefined);
        case "session-reused":
          return encode(false);
      }
      if (forward) {
        return encode(forward(current.transport as unknown as Record<string, unknown>, values));
      }
      return unsupported(
        `TLSSocket ${operation}`,
        "wasi:tls@0.3.0-draft exposes no certificates, ciphers, sessions or renegotiation",
      );
    },
    write(id, token, data) {
      complete(id, token, connection(id).write(data));
    },
    end(id, token) {
      complete(id, token, connection(id).end());
    },
    release(id) {
      connections.get(id)?.release();
      connections.delete(id);
    },
  };
}
