import { Duplex, duplexPair } from "node:stream";
import { once } from "node:events";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { expect, test } from "vitest";
import { createTls } from "../../../../../src/wasi/0.2.x/node/24.x.x/tls/core.js";
import { createNet } from "../../../../../src/wasi/0.2.x/node/24.x.x/net/core.js";
import type { SocketBase } from "../../../../../src/wasi/0.2.x/node/24.x.x/net/socket.js";
import type { TlsSocket } from "../../../../../src/wasi/0.2.x/node/24.x.x/tls/types.js";
import {
  createWasiTlsImplementation,
  type TransportOptions,
} from "../../../../../src/wasi/0.3.x/node/tls/impl/wasi-tls.js";
import { CLOSE_NOTIFY, createFakeHost, FakeError, HELLO, xor } from "./helpers/fake-wasi-tls.js";

function setup() {
  const host = createFakeHost();
  const transports: TransportOptions[] = [];
  const [transport, peer] = duplexPair();
  // Composed as jco's generated `node:tls` adapter does.
  const implementation = createWasiTlsImplementation({
    client: host.client,
    connectTransport(options) {
      transports.push(options);
      return transport as unknown as never;
    },
  });
  const { api: tls, dispatch } = createTls(implementation);
  implementation.attachDispatch(dispatch);
  return { host, tls, transport, peer, transports };
}

/** Records everything a stream emits, from now on, without consuming it through an iterator. */
function collect(stream: Duplex) {
  const chunks: Buffer[] = [];
  let total = 0;
  const waiters: Array<{ length: number; resolve: () => void }> = [];
  stream.on("data", (chunk: Buffer) => {
    chunks.push(Buffer.from(chunk));
    total += chunk.length;
    for (const waiter of [...waiters]) {
      if (total >= waiter.length) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  });
  return {
    bytes: () => Buffer.concat(chunks),
    async until(length: number): Promise<Buffer> {
      if (total < length) {
        await new Promise<void>((resolve) => waiters.push({ length, resolve }));
      }
      return Buffer.concat(chunks);
    },
  };
}

/** Connects over `peer` and returns a collector of the records sent after the handshake. */
async function connected(socket: TlsSocket, peer: Duplex) {
  const wire = collect(peer);
  await once(socket, "secureConnect");
  expect((await wire.until(HELLO.length)).subarray(0, HELLO.length)).toEqual(Buffer.from(HELLO));
  return {
    bytes: () => wire.bytes().subarray(HELLO.length),
    until: async (length: number) =>
      (await wire.until(HELLO.length + length)).subarray(HELLO.length),
  };
}

/** Starts a loopback TCP server and returns the server side of the next connection. */
async function loopback() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const accepted = once(server, "connection") as Promise<[Socket]>;
  const client = netConnect({ host: "127.0.0.1", port });
  await once(client, "connect");
  const [remote] = await accepted;
  server.close();
  return { client, remote };
}

/**
 * Connects jco's `node:net`, which components use as the transport, to an in-memory peer. Its
 * blocking read fails the test: in a component it would stop the TLS records from being copied.
 */
async function guestTransport() {
  const written: Uint8Array[] = [];
  const incoming: Uint8Array[] = [];
  const peer = { written, incoming, ended: false };
  const input = {
    blockingRead(): Uint8Array {
      throw new Error("a blocking read stops the component");
    },
    read(): Uint8Array {
      const chunk = incoming.shift();
      if (!chunk && peer.ended) {
        throw { tag: "closed" };
      }
      return chunk ?? new Uint8Array();
    },
  };
  const output = {
    blockingWriteAndFlush: (bytes: Uint8Array): void => void written.push(bytes.slice()),
  };
  const net = createNet({
    instanceNetwork: { instanceNetwork: () => ({}) },
    ipNameLookup: {
      resolveAddresses() {
        const addresses = [
          { tag: "ipv4" as const, val: [192, 0, 2, 8] as [number, number, number, number] },
        ];
        return {
          resolveNextAddress: () => addresses.shift(),
          subscribe: () => ({ block() {} }),
        };
      },
    },
    tcpCreateSocket: {
      createTcpSocket: () => ({
        startConnect() {},
        finishConnect: () => [input, output],
        subscribe: () => ({ block() {} }),
        shutdown() {},
      }),
    },
    wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  });
  const transport = net.connect(5432, "db.example") as SocketBase;
  await new Promise<void>((resolve) => transport.once("connect", () => resolve()));
  return { transport, peer };
}

/** Records a socket's events by name, with error messages. */
function events(socket: Duplex) {
  const seen: string[] = [];
  socket.on("end", () => seen.push("end"));
  socket.on("finish", () => seen.push("finish"));
  socket.on("error", (error: Error) => seen.push(`error: ${error.message}`));
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      seen.push("close");
      resolve();
    }),
  );
  return { seen, closed };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("wraps an existing socket and carries cleartext both ways through the host", async () => {
  const { host, tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const fromClient = await connected(socket, peer);
  expect(socket.authorized).toBe(true);
  expect(socket.encrypted).toBe(true);
  expect(socket.servername).toBe("db.example");
  expect(host.serverNames).toEqual(["db.example"]);

  socket.write("ping");
  // The peer sees records, not cleartext.
  expect(Buffer.from(xor(await fromClient.until(4))).toString()).toBe("ping");

  peer.write(xor(Buffer.from("pong")));
  const [data] = await once(socket, "data");
  expect(Buffer.from(data).toString()).toBe("pong");
  socket.destroy();
});

test("verifies servername, then host, and passes an IP host as the name", () => {
  for (const [options, expected] of [
    [{ host: "10.0.0.5", servername: "db.internal" }, "db.internal"],
    [{ host: "db.example" }, "db.example"],
    [{ host: "10.0.0.5" }, "10.0.0.5"],
  ] as const) {
    const { host, tls, transport } = setup();
    // The handshake starts synchronously, so the host has seen the name on return.
    const socket = tls.connect({ socket: transport as never, ...options });
    expect(host.serverNames).toEqual([expected]);
    socket.destroy();
  }
});

test("opens a TCP transport when no socket is given", async () => {
  const { tls, transports, host, peer } = setup();
  const socket = tls.connect(5432, "db.example");
  await connected(socket, peer);
  expect(transports).toEqual([{ host: "db.example", port: 5432 }]);
  expect(host.serverNames).toEqual(["db.example"]);
  socket.destroy();
});

test("takes port, host and options in Node's argument forms", () => {
  for (const [args, expected] of [
    [[5432, { host: "db.example" }], { host: "db.example", port: 5432 }],
    [[5432, "db.example", {}], { host: "db.example", port: 5432 }],
    // An options object overrides the positional port and host.
    [[1, "other.example", { host: "db.example", port: 5432 }], { host: "db.example", port: 5432 }],
    [[{ host: "db.example", port: 5432 }], { host: "db.example", port: 5432 }],
    [[5432], { host: "localhost", port: 5432 }],
  ] as const) {
    const { tls, transports, host } = setup();
    const socket = (tls.connect as (...values: unknown[]) => TlsSocket)(...args);
    expect(transports).toEqual([expected]);
    expect(host.serverNames).toEqual([expected.host]);
    socket.destroy();
  }
});

test("passes net options to the transport it opens and re-emits its timeout", async () => {
  const { tls, transports, transport, peer } = setup();
  const socket = tls.connect({
    host: "db.example",
    port: 5432,
    timeout: 1000,
    family: 4,
    allowHalfOpen: true,
  });
  await connected(socket, peer);
  expect(transports).toEqual([
    { host: "db.example", port: 5432, timeout: 1000, family: 4, allowHalfOpen: true },
  ]);

  let timeouts = 0;
  socket.setTimeout(500, () => timeouts++);
  transport.emit("timeout");
  transport.emit("timeout");
  // Like Node, a callback passed to setTimeout runs once.
  expect(timeouts).toBe(1);
  socket.destroy();
});

test("rejects options that would change trust, identity or negotiation", () => {
  const { tls, transport, host } = setup();
  for (const options of [
    { ca: "pem" },
    { cert: "pem", key: "pem" },
    { pfx: "pfx" },
    { rejectUnauthorized: false },
    { ALPNProtocols: ["postgresql"] },
    { checkServerIdentity: () => undefined },
    { minVersion: "TLSv1.3" as const },
    { ciphers: "HIGH" },
  ]) {
    expect(() =>
      tls.connect({ socket: transport as never, host: "db.example", ...options }),
    ).toThrow(expect.objectContaining({ code: "ERR_JCO_UNSUPPORTED_NODE_API" }));
  }
  expect(host.connectors).toBe(0);
  // Node's defaults leave the protocol choice to the host, so they are accepted.
  expect(() =>
    tls
      .connect({
        socket: transport as never,
        host: "db.example",
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      })
      .destroy(),
  ).not.toThrow();
});

test("a failed handshake destroys the socket with the host's reason", async () => {
  const { tls, transport, host } = setup();
  const failure = new FakeError("invalid peer certificate: UnknownIssuer");
  host.failHandshake = failure;
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const order: string[] = [];
  socket.on("error", () => order.push("tls error"));
  transport.on("close", () => order.push("transport close"));
  const transportClosed = once(transport, "close");
  const [error] = await once(socket, "error");
  expect(error).toMatchObject({ code: "ERR_JCO_WASI_TLS" });
  expect(error.message).toContain("invalid peer certificate: UnknownIssuer");
  expect(failure.disposed).toBe(true);
  await transportClosed;
  // Clients that also watch the transport must see the TLS error first.
  expect(order).toEqual(["tls error", "transport close"]);
});

test("a failed handshake is reported as an error even if the host ends its output first", async () => {
  const { tls, transport, peer, host } = setup();
  let release!: () => void;
  host.handshakeGate = new Promise((resolve) => (release = resolve));
  host.failHandshake = new FakeError("invalid peer certificate: UnknownIssuer");
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const events: string[] = [];
  socket.on("end", () => events.push("end"));
  socket.on("error", (error) => events.push(error.message));
  socket.on("data", () => {});
  // events.once would reject on the error this test expects.
  const closed = new Promise((resolve) => socket.once("close", resolve));
  // The transport closing ends the decrypted stream while the handshake is still pending.
  peer.end();
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await closed;
  expect(events).toEqual([expect.stringContaining("UnknownIssuer")]);
});

test("end() sends close_notify and half-closes the transport once the host is done", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const fromClient = await connected(socket, peer);
  const ended = once(peer, "end");
  socket.end("bye");
  await ended;
  const sent = fromClient.bytes();
  expect(Buffer.from(xor(sent.subarray(0, 3))).toString()).toBe("bye");
  // close_notify reaches the transport before its end.
  expect(sent.subarray(3)).toEqual(Buffer.from(CLOSE_NOTIFY));
});

test("the server closing the connection ends the socket without an error", async () => {
  const { client, remote } = await loopback();
  const { tls } = setup();
  const socket = tls.connect({ socket: client as never, host: "db.example" });
  await once(socket, "secureConnect");
  const { seen, closed } = events(socket);
  socket.resume();
  // The transport has ended its own side by the time close_notify is ready, so it is dropped.
  remote.end();
  await closed;
  expect(seen).toEqual(["end", "finish", "close"]);
});

test("the transport closing without an error closes the socket and its handles", async () => {
  const { client } = await loopback();
  const { tls, host } = setup();
  const socket = tls.connect({ socket: client as never, host: "db.example" });
  await once(socket, "secureConnect");
  const { seen, closed } = events(socket);
  socket.resume();
  client.destroy();
  await closed;
  expect(seen).toEqual(["end", "finish", "close"]);
  await settle();
  expect(host.tracker.open.size).toBe(0);
  expect(host.tracker.doubleDrops).toBe(0);
});

test("the transport closing closes a half-open socket, and fails later writes", async () => {
  const { client, remote } = await loopback();
  const { tls } = setup();
  const socket = tls.connect({
    socket: client as never,
    host: "db.example",
    allowHalfOpen: true,
  });
  await once(socket, "secureConnect");
  const { seen, closed } = events(socket);
  socket.resume();
  remote.resume();
  remote.end();
  await closed;
  expect(seen).toEqual(["end", "close"]);
  const written = new Promise<Error | null | undefined>((resolve) => socket.write("late", resolve));
  expect(await written).toMatchObject({ code: "ERR_STREAM_DESTROYED" });
});

test("data written after the transport was ended elsewhere is reported, not dropped", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  await connected(socket, peer);
  const { seen, closed } = events(socket);
  transport.end();
  socket.write("late");
  await closed;
  expect(seen).toEqual([expect.stringContaining("closed before the data was sent"), "close"]);
});

test("the transport ending ends the readable side", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({
    socket: transport as never,
    host: "db.example",
    allowHalfOpen: true,
  });
  await connected(socket, peer);
  socket.resume();
  peer.end(xor(Buffer.from("last")));
  await once(socket, "end");
  socket.destroy();
});

test("moves large writes and reads in order", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const fromClient = await connected(socket, peer);
  const payload = Buffer.alloc(1024 * 1024, 7);
  payload[0] = 1;
  payload[payload.length - 1] = 9;
  socket.write(payload);
  const received = Buffer.from(xor(await fromClient.until(payload.length)));
  expect(received.equals(payload)).toBe(true);

  const back = Buffer.alloc(512 * 1024, 3);
  back[0] = 4;
  back[back.length - 1] = 8;
  const fromServer = collect(socket as unknown as Duplex);
  peer.write(xor(back));
  expect((await fromServer.until(back.length)).equals(back)).toBe(true);
  socket.destroy();
});

test("destroy releases every stream handle exactly once", async () => {
  const { tls, transport, host, peer } = setup();
  const socket: TlsSocket = tls.connect({ socket: transport as never, host: "db.example" });
  await connected(socket, peer);
  socket.destroy();
  await settle();
  expect(host.tracker.doubleDrops).toBe(0);
  expect(host.tracker.open.size).toBe(0);
  expect(transport.destroyed).toBe(true);
});

test("server-side, context and inspection APIs are explicitly unsupported", async () => {
  const { tls, transport, peer } = setup();
  expect(() => tls.createServer()).toThrow(/only provides a client/);
  expect(() => tls.createSecureContext({})).toThrow(/host policy/);
  expect(() => new tls.TLSSocket(undefined, { isServer: true } as never)).toThrow(
    expect.objectContaining({ code: "ERR_JCO_UNSUPPORTED_NODE_API" }),
  );
  expect(tls.rootCertificates).toEqual([]);
  expect(tls.getCiphers()).toEqual([]);

  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  await connected(socket, peer);
  expect(() => socket.getPeerCertificate()).toThrow(/exposes no certificates/);
  expect(() => socket.getCipher()).toThrow(/exposes no certificates/);
  expect(socket.getProtocol()).toBeNull();
  socket.destroy();
});

test("destroy after end closes a transport that never finished flushing", async () => {
  // Writes complete, but the transport never finishes, like a peer that stopped reading.
  const transport = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
    final() {},
  });
  const { tls } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  await once(socket, "secureConnect");
  socket.end();
  await settle();
  expect(transport.writableEnded).toBe(true);
  expect(socket.writableFinished).toBe(false);
  socket.destroy();
  await settle();
  expect(transport.destroyed).toBe(true);
});

test("end completes once the transport has flushed close_notify", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const wire = await connected(socket, peer);
  let transportFinished = false;
  transport.once("finish", () => (transportFinished = true));
  await new Promise<void>((resolve) => socket.end(resolve));
  expect(transportFinished).toBe(true);
  expect(wire.bytes()).toEqual(Buffer.from(CLOSE_NOTIFY));
});

test("a listener's exception destroys the socket with that error", async () => {
  const { tls, transport, peer, host } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  await connected(socket, peer);
  const { seen, closed } = events(socket);
  socket.on("data", () => {
    throw new Error("query callback failed");
  });
  // Once flowing, the core emits each chunk while the implementation delivers it.
  await settle();
  peer.write(xor(Buffer.from("row")));
  await closed;
  expect(seen).toEqual(["error: query callback failed", "close"]);
  await settle();
  expect(host.tracker.open.size).toBe(0);
});

test("a secureConnect listener's exception destroys the socket with that error", async () => {
  const { tls, transport } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" }, () => {
    throw new Error("connect callback failed");
  });
  const { seen, closed } = events(socket);
  await closed;
  expect(seen).toEqual(["error: connect callback failed", "close"]);
});

test("data the server sends first is delivered after secureConnect", async () => {
  const { tls, transport, peer, host } = setup();
  let open!: () => void;
  host.handshakeGate = new Promise((resolve) => (open = resolve));
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const order: string[] = [];
  socket.on("secureConnect", () => order.push("secureConnect"));
  socket.on("data", (chunk: Buffer) =>
    order.push(`data: ${chunk} (authorized: ${socket.authorized})`),
  );
  peer.resume();
  peer.write(xor(Buffer.from("greeting")));
  await settle();
  expect(order).toEqual([]);
  open();
  await settle();
  expect(order).toEqual(["secureConnect", "data: greeting (authorized: true)"]);
  socket.destroy();
});

test("transport controls on a closed socket do nothing, as in Node", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  await connected(socket, peer);
  socket.destroy();
  await once(socket, "close");
  expect(() => socket.setTimeout(0).setNoDelay().setKeepAlive(false).ref().unref()).not.toThrow();
  expect(socket.address()).toEqual({});
});

test("completes a handshake and carries data over the guest's node:net", async () => {
  const { transport, peer } = await guestTransport();
  const { tls } = setup();
  const socket = tls.connect({ socket: transport as never });
  await once(socket, "secureConnect");
  socket.write("ping");
  peer.incoming.push(xor(Buffer.from("pong")));
  const [data] = await once(socket, "data");
  expect(Buffer.from(data).toString()).toBe("pong");
  expect(Buffer.concat(peer.written)).toEqual(Buffer.concat([HELLO, xor(Buffer.from("ping"))]));
  const { seen, closed } = events(socket);
  peer.ended = true;
  await closed;
  expect(seen).toEqual(["end", "finish", "close"]);
});

test("destroying the guest's node:net transport closes the socket and its handles", async () => {
  const { transport } = await guestTransport();
  const { tls, host } = setup();
  const socket = tls.connect({ socket: transport as never });
  await once(socket, "secureConnect");
  const { closed } = events(socket);
  socket.resume();
  transport.destroy();
  await closed;
  await settle();
  expect(host.tracker.open.size).toBe(0);
});

test("verifies the host the given socket connected to when no name is passed", async () => {
  const { transport } = await guestTransport();
  const { tls, host } = setup();
  const socket = tls.connect({ socket: transport as never });
  expect(host.serverNames).toEqual(["db.example"]);
  socket.destroy();
});

test("a slow reader gets everything sent before the server closed", async () => {
  const { client, remote } = await loopback();
  const { tls } = setup();
  const socket = tls.connect({ socket: client as never, host: "db.example" });
  await once(socket, "secureConnect");
  const chunks: Buffer[] = [];
  remote.write(xor(Buffer.from("one,")));
  for await (const chunk of socket as unknown as AsyncIterable<Buffer>) {
    if (!chunks.length) {
      remote.write(xor(Buffer.from("two,")));
      remote.end(xor(Buffer.from("three")));
      await once(client, "close");
      await settle();
    }
    chunks.push(chunk);
  }
  expect(Buffer.concat(chunks).toString()).toBe("one,two,three");
});

test.each([false, true])(
  "a paused socket stays readable after its transport closes (allowHalfOpen: %s)",
  async (allowHalfOpen) => {
    const { client, remote } = await loopback();
    const { tls, host } = setup();
    const socket = tls.connect({ socket: client as never, host: "db.example", allowHalfOpen });
    await once(socket, "secureConnect");
    socket.pause();
    const { seen, closed } = events(socket);
    remote.end(xor(Buffer.from("last")));
    await once(client, "close");
    await settle();
    expect(seen).toEqual([]);
    const received = collect(socket as unknown as Duplex);
    socket.resume();
    await closed;
    expect(received.bytes().toString()).toBe("last");
    expect(seen).toEqual(allowHalfOpen ? ["end", "close"] : ["end", "finish", "close"]);
    await settle();
    expect(host.tracker.open.size).toBe(0);
  },
);

test("end(data) fails if the transport has already ended", async () => {
  const { tls, transport, peer } = setup();
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  await connected(socket, peer);
  const { seen, closed } = events(socket);
  transport.end();
  socket.end("late");
  await closed;
  expect(seen).toEqual([expect.stringContaining("closed before the data was sent"), "close"]);
});

test("errors from listeners and the transport are reported unchanged", async () => {
  // Neither can be encoded as data.
  const failure = Object.assign(new RangeError("failed", { cause: "reason" }), { retry() {} });
  for (const source of ["listener", "transport"]) {
    const { tls, transport, peer } = setup();
    const socket = tls.connect({ socket: transport as never, host: "db.example" });
    await connected(socket, peer);
    socket.on("data", () => {
      throw failure;
    });
    const reported = new Promise((resolve) => socket.once("error", resolve));
    if (source === "listener") {
      await settle();
      peer.write(xor(Buffer.from("row")));
    } else {
      transport.destroy(failure);
    }
    expect(await reported).toBe(failure);
  }
});

test("a failed handshake is reported even if the host first stops reading", async () => {
  const { tls, transport, peer, host } = setup();
  let fail!: (error: Error) => void;
  host.client.Connector.connect = () => new Promise((_resolve, reject) => (fail = reject));
  host.client.Connector.prototype.receive = (ciphertext) => {
    const records = ciphertext[Symbol.asyncIterator]();
    void records.next().then(async () => {
      // The next record is queued by now, and is refused.
      await settle();
      await records.return?.();
      await settle();
      fail(
        Object.assign(new Error("[object Object] (see error.payload)"), {
          payload: new FakeError("invalid peer certificate: UnknownIssuer"),
        }),
      );
    });
    return [
      { next: () => new Promise(() => {}), drop() {} },
      {
        read: async () => ({ tag: "err", val: new FakeError("broken pipe") }),
        drop() {},
      },
    ];
  };
  const socket = tls.connect({ socket: transport as never, host: "db.example" });
  const { seen, closed } = events(socket);
  peer.write("certificate");
  peer.write("finished");
  await closed;
  expect(seen).toEqual([expect.stringContaining("UnknownIssuer"), "close"]);
});

test("a server's close finishes the socket even if the host is slow to end its output", async () => {
  const { client, remote } = await loopback();
  const { tls, host } = setup();
  const send = host.client.Connector.prototype.send;
  host.client.Connector.prototype.send = function (cleartext) {
    async function* neverEnding() {
      yield* cleartext;
      await new Promise(() => {});
    }
    return send.call(this, neverEnding());
  };
  const socket = tls.connect({ socket: client as never, host: "db.example" });
  await once(socket, "secureConnect");
  const { seen, closed } = events(socket);
  socket.resume();
  remote.end();
  await closed;
  expect(seen).toEqual(["end", "finish", "close"]);
});
