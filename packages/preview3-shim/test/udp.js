import dgram from "node:dgram";

import { describe, test, expect, beforeAll, afterAll, afterEach } from "vitest";
import {
  UdpSocket,
  createUdpSocket,
  makeIpAddress,
  IP_ADDRESS_FAMILY,
} from "@bytecodealliance/preview3-shim/sockets";

const ipv4LocalAddress = makeIpAddress("ipv4", "127.0.0.1", 0);
const ipv6LocalAddress = makeIpAddress("ipv6", "::1", 0);

const createIpv4Socket = () => createUdpSocket(IP_ADDRESS_FAMILY.IPV4);
const createIpv6Socket = () => createUdpSocket(IP_ADDRESS_FAMILY.IPV6);

describe("UDP Socket Creation", () => {
  test("creates an IPv4 UDP socket", async () => {
    const sock = createUdpSocket(IP_ADDRESS_FAMILY.IPV4);
    expect(sock).toBeInstanceOf(UdpSocket);
    expect(sock.getAddressFamily()).toBe(IP_ADDRESS_FAMILY.IPV4);

    // The first worker resource has ID 0n. Ensure it is not mistaken for an
    // absent resource during disposal.
    sock.bind(ipv4LocalAddress);
    const localAddress = sock.getLocalAddress();
    sock[Symbol.dispose]();

    const replacement = createIpv4Socket();
    expect(() => replacement.bind(localAddress)).not.toThrow();
    replacement[Symbol.dispose]();
  });

  test("creates an IPv6 UDP socket", async () => {
    const sock = createIpv6Socket();
    expect(sock).toBeInstanceOf(UdpSocket);
    expect(sock.getAddressFamily()).toBe(IP_ADDRESS_FAMILY.IPV6);

    sock[Symbol.dispose]();
  });

  test("throws on invalid address family", async () => {
    await expect(() => createUdpSocket("invalid")).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-argument" } }),
    );
  });
});

describe("UDP Socket Bind", () => {
  test("binds to a local IPv4 address", async () => {
    const sock = createIpv4Socket();
    expect(sock.bind(ipv4LocalAddress)).toBeUndefined();

    const local = sock.getLocalAddress();
    expect(local.tag).toBe(IP_ADDRESS_FAMILY.IPV4);
    expect(local.val.address).toStrictEqual([127, 0, 0, 1]);
    expect(local.val.port).toBeGreaterThan(0);

    sock[Symbol.dispose]();
  });

  test("throws when binding with mismatched family", async () => {
    const sock = await createIpv4Socket();
    await expect(() => sock.bind(ipv6LocalAddress)).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-argument" } }),
    );
  });

  test("throws when binding twice", async () => {
    const sock = await createIpv4Socket();
    await sock.bind(ipv4LocalAddress);
    await expect(() => sock.bind(ipv4LocalAddress)).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-state" } }),
    );
  });

  test("throws on send without a remote address", async () => {
    const sock = await createIpv4Socket();
    await expect(sock.send(new Uint8Array([1, 2, 3]))).rejects.toSatisfy(
      (err) => err.payload.tag === "invalid-argument",
    );
  });
});

describe("UDP Send/Receive without connect", () => {
  let server, port;

  beforeAll(async () => {
    server = dgram.createSocket("udp4");
    server.on("message", (msg, rinfo) => {
      server.send(Buffer.from("pong"), rinfo.port, rinfo.address);
    });

    await new Promise((resolve) => {
      server.bind(0, "127.0.0.1", () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  afterAll(() => {
    server.close();
  });

  test("sends and receives via unconnected socket", async () => {
    const sock = createIpv4Socket();
    sock.bind(makeIpAddress("ipv4", "127.0.0.1", 0));

    const recvPromise = sock.receive();
    const msg = new TextEncoder().encode("hello");
    await sock.send(msg, makeIpAddress("ipv4", "127.0.0.1", port));

    const [data, addr] = await recvPromise;

    expect(data).toStrictEqual(new Uint8Array(Buffer.from("pong")));
    expect(addr.tag).toBe(IP_ADDRESS_FAMILY.IPV4);
    expect(addr.val.port).toBe(port);

    sock[Symbol.dispose]();
  });

  test("send with explicit address binds an unbound socket", async () => {
    const sock = createIpv4Socket();

    await expect(
      sock.send(new TextEncoder().encode("hello"), makeIpAddress("ipv4", "127.0.0.1", port)),
    ).resolves.toBeUndefined();

    const local = sock.getLocalAddress();
    expect(local.tag).toBe(IP_ADDRESS_FAMILY.IPV4);
    expect(local.val.port).toBeGreaterThan(0);

    sock[Symbol.dispose]();
  });

  test("sends and receives via connected socket", async () => {
    const sock = createIpv4Socket();
    sock.bind(makeIpAddress("ipv4", "127.0.0.1", 0));
    sock.connect(makeIpAddress("ipv4", "127.0.0.1", port));

    const recvPromise = sock.receive();
    const msg = new TextEncoder().encode("ping");
    await sock.send(msg);

    const [data, addr] = await recvPromise;
    expect(data).toStrictEqual(new Uint8Array(Buffer.from("pong")));
    expect(addr.tag).toBe(IP_ADDRESS_FAMILY.IPV4);
    expect(addr.val.port).toBe(port);

    sock[Symbol.dispose]();
  });

  test("returns queued datagrams", async () => {
    const server = createIpv4Socket();
    server.bind(makeIpAddress("ipv4", "127.0.0.1", 0));
    const serverAddress = server.getLocalAddress();
    const client = createIpv4Socket();
    client.bind(makeIpAddress("ipv4", "0.0.0.0", 0));
    client.connect(serverAddress);
    const clientAddress = client.getLocalAddress();

    await client.send(new Uint8Array(0));
    await client.send(new TextEncoder().encode("Hello, world!"), serverAddress);

    const first = await server.receive();
    expect(first[0]).toStrictEqual(new Uint8Array(0));
    expect(first[1]).toStrictEqual(clientAddress);

    const second = await server.receive();
    expect(second[0]).toStrictEqual(new TextEncoder().encode("Hello, world!"));
    expect(second[1]).toStrictEqual(clientAddress);

    server[Symbol.dispose]();
    client[Symbol.dispose]();
  });

  // What a guest's cancellation of the call does to the promise
  const cancel = (receive) => receive[Symbol.dispose]();
  const text = ([data]) => new TextDecoder().decode(data);

  // Sockets of the running test, closed after it even if an assertion failed
  const opened = [];
  afterEach(() => {
    for (const socket of opened.splice(0)) {
      socket[Symbol.dispose]();
    }
  });

  function createPair() {
    const receiver = createIpv4Socket();
    const sender = createIpv4Socket();
    opened.push(receiver, sender);
    receiver.bind(ipv4LocalAddress);
    sender.bind(ipv4LocalAddress);
    return {
      receiver,
      send: (message) => sender.send(new TextEncoder().encode(message), receiver.getLocalAddress()),
    };
  }

  test("a cancelled receive takes no datagram", async () => {
    const pair = createPair();
    const cancelled = pair.receiver.receive();
    cancel(cancelled);
    await expect(cancelled).rejects.toThrow();

    await pair.send("first");
    expect(text(await pair.receiver.receive())).toBe("first");
  });

  test("a receive behind a cancelled one gets the next datagram", async () => {
    const pair = createPair();
    const cancelled = pair.receiver.receive();
    cancelled.catch(() => {});
    const next = pair.receiver.receive();
    cancel(cancelled);

    await pair.send("first");
    expect(text(await next)).toBe("first");
  });

  test("a datagram that came before the cancellation is received next", async () => {
    const pair = createPair();
    const cancelled = pair.receiver.receive();
    await pair.send("first");
    await cancelled;
    await pair.send("second");
    cancel(cancelled);
    await cancelled;

    expect(text(await pair.receiver.receive())).toBe("first");
    expect(text(await pair.receiver.receive())).toBe("second");
  });

  test("each of several receives gets a datagram of its own", async () => {
    const pair = createPair();
    const receives = [pair.receiver.receive(), pair.receiver.receive()];
    await pair.send("first");
    await pair.send("second");
    expect((await Promise.all(receives)).map(text)).toStrictEqual(["first", "second"]);
  });

  test("closing the socket ends a receive", async () => {
    const pair = createPair();
    const waiting = pair.receiver.receive();
    pair.receiver[Symbol.dispose]();
    await expect(waiting).rejects.toThrow();
  });

  test("disconnect allows send with explicit address", async () => {
    const sock = createIpv4Socket();
    sock.bind(makeIpAddress("ipv4", "127.0.0.1", 0));
    sock.connect(makeIpAddress("ipv4", "127.0.0.1", port));
    sock.disconnect();
    const payload = new Uint8Array([9, 8, 7]);
    await expect(
      sock.send(payload, makeIpAddress("ipv4", "127.0.0.1", port)),
    ).resolves.toBeUndefined();

    sock[Symbol.dispose]();
  });

  test("send throws invalid-argument when remote-address mismatches connected peer", async () => {
    const sock = await createIpv4Socket();
    await sock.bind(makeIpAddress("ipv4", "127.0.0.1", 0));
    const peerA = makeIpAddress("ipv4", "127.0.0.1", 40000);
    const peerB = makeIpAddress("ipv4", "127.0.0.1", 40001);
    await sock.connect(peerA);
    const payload = new Uint8Array([0x01, 0x02, 0x03]);
    await expect(sock.send(payload, peerB)).rejects.toSatisfy(
      (err) => err.payload.tag === "invalid-argument",
    );

    sock[Symbol.dispose]();
  });
});
