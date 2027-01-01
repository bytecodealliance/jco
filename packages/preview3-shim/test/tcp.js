import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { StreamReader, stream } from "@bytecodealliance/preview3-shim/stream";

import net from "node:net";

import {
  TcpSocket,
  createTcpSocket,
  makeIpAddress,
  IP_ADDRESS_FAMILY,
} from "@bytecodealliance/preview3-shim/sockets";

const ipv4LocalAddress = makeIpAddress("ipv4", "127.0.0.1", 0);
const ipv6LocalAddress = makeIpAddress("ipv6", "::1", 0);

const createIpv4Socket = () => createTcpSocket(IP_ADDRESS_FAMILY.IPV4);
const createIpv6Socket = () => createTcpSocket(IP_ADDRESS_FAMILY.IPV6);

describe("TCP Socket Creation", () => {
  test("should create an IPv4 socket", async () => {
    const socket = createTcpSocket(IP_ADDRESS_FAMILY.IPV4);

    expect(socket).toBeInstanceOf(TcpSocket);
    expect(socket.getAddressFamily()).toBe(IP_ADDRESS_FAMILY.IPV4);

    // The first worker resource has ID 0n. Ensure it is not mistaken for an
    // absent resource during disposal.
    socket.bind(ipv4LocalAddress);
    const localAddress = socket.getLocalAddress();
    socket[Symbol.dispose]();

    const replacement = createIpv4Socket();
    expect(() => replacement.bind(localAddress)).not.toThrow();
    replacement[Symbol.dispose]();
  });

  test("should create an IPv6 socket", async () => {
    const socket = await createTcpSocket(IP_ADDRESS_FAMILY.IPV6);

    expect(socket).toBeInstanceOf(TcpSocket);
    expect(socket.getAddressFamily()).toBe(IP_ADDRESS_FAMILY.IPV6);
  });

  test("should throw on invalid address family", async () => {
    expect(() => createTcpSocket("invalid")).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-argument" } }),
    );
  });
});

describe("TCP Socket Bind", () => {
  test("should bind to a local IPv4 address", async () => {
    const client = createIpv4Socket();
    expect(client.bind(ipv4LocalAddress)).toBeUndefined();
  });

  test("should bind to a local IPv6 address", async () => {
    const client = createIpv6Socket();
    expect(client.bind(ipv6LocalAddress)).toBeUndefined();
  });

  test("should throw when binding with mismatched address family", async () => {
    const client = createIpv4Socket();
    await expect(() => client.bind(ipv6LocalAddress)).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-argument" } }),
    );
  });

  test("should throw when binding already bound socket", async () => {
    const client = await createIpv4Socket();
    await client.bind(ipv4LocalAddress);
    expect(() => client.bind(ipv4LocalAddress)).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-state" } }),
    );
  });

  test("should return local address after binding", async () => {
    const client = createIpv4Socket();
    client.bind(ipv4LocalAddress);
    const localAddr = client.getLocalAddress();

    expect(localAddr).toBeDefined();
    expect(localAddr.tag).toBe(IP_ADDRESS_FAMILY.IPV4);
    expect(localAddr.val.address).toStrictEqual([127, 0, 0, 1]);
    expect(typeof localAddr.val.port).toBe("number");
    expect(localAddr.val.port).toBeGreaterThan(0);
  });
});

describe("TCP Socket Listen", () => {
  test("should listen on a bound socket", async () => {
    const client = createIpv4Socket();
    client.bind(ipv4LocalAddress);
    const stream = client.listen();

    expect(stream).toBeInstanceOf(StreamReader);
    expect(client.getIsListening()).toBe(true);
  });

  test("should allow to listen on unbound socket", async () => {
    const client = createIpv4Socket();
    expect(() => client.listen()).not.toThrow();
    expect(client.getIsListening()).toBe(true);
  });

  test("should throw when listening on already listening socket", async () => {
    const client = createIpv4Socket();
    client.bind(ipv4LocalAddress);
    client.listen();

    expect(() => client.listen()).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-state" } }),
    );
  });

  test("should allow backlog size configuration before listening", async () => {
    const client = createIpv4Socket();

    client.setListenBacklogSize(1000n);
    client.bind(ipv4LocalAddress);
    const stream = client.listen();

    expect(stream).toBeInstanceOf(StreamReader);
    expect(client.getIsListening()).toBe(true);
  });

  test("should throw when setting backlog size to 0", async () => {
    const client = await createIpv4Socket();

    await expect(() => client.setListenBacklogSize(0n)).toThrow(
      expect.objectContaining({ payload: { tag: "invalid-argument" } }),
    );
  });

  test("should throw when setting backlog size on listening socket", async () => {
    const client = createIpv4Socket();
    client.bind(ipv4LocalAddress);
    client.listen();

    expect(() => client.setListenBacklogSize(1000n)).toThrow(
      expect.objectContaining({ payload: { tag: "not-supported" } }),
    );
  });

  test("accepts a preview3 client and exchanges data", async () => {
    const listener = createIpv4Socket();
    listener.bind(makeIpAddress("ipv4", "127.0.0.1", 0));
    const localAddr = listener.getLocalAddress();
    const acceptStream = listener.listen();

    // Create and connect client
    const client = createIpv4Socket();
    await client.connect(localAddr);

    // Accept the incoming connection
    const conn = await acceptStream.read();
    expect(conn.getAddressFamily()).toBe(IP_ADDRESS_FAMILY.IPV4);
    expect(conn.getIsListening()).toBe(false);

    // Send message from client to server
    const { tx: tx1, rx: rx1 } = stream();
    const msg1 = "hello-server";
    await tx1.write(new TextEncoder().encode(msg1));
    await tx1.close();

    await client.send(rx1);

    // Receive and verify the message on server
    const [srvReader] = conn.receive();
    const buf1 = await srvReader.readAll();
    expect(buf1.toString()).toBe(msg1);

    // Dispose all resources
    conn[Symbol.dispose]();
    client[Symbol.dispose]();
    listener[Symbol.dispose]();
  });
});

describe("Server closure", () => {
  test("disposing listener closes server and ends accept stream", async () => {
    const listener = createTcpSocket(IP_ADDRESS_FAMILY.IPV4);
    listener.bind(makeIpAddress("ipv4", "127.0.0.1", 0));
    const addr = listener.getLocalAddress();
    const acceptStream = listener.listen();

    listener[Symbol.dispose]();
    expect(listener.getIsListening()).toBe(false);

    const client = createTcpSocket(IP_ADDRESS_FAMILY.IPV4);
    await expect(client.connect(addr)).rejects.toThrow();
    client[Symbol.dispose]();

    const val = await acceptStream.read();
    expect(val).toBeNull();
  });
});

describe("Integration: TCP Socket Send", () => {
  let server;
  let port;
  let received = Buffer.alloc(0);

  beforeAll(async () => {
    server = net.createServer((sock) => {
      sock.on("data", (chunk) => {
        received = Buffer.concat([received, chunk]);
      });
    });

    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  afterAll(() => {
    server.close();
  });

  test("sends multiple chunks via stream()", async () => {
    const client = createIpv4Socket();
    const addr = makeIpAddress("ipv4", "127.0.0.1", port);
    await client.connect(addr);

    // prepare chunked stream
    const { tx, rx } = stream();
    const encoder = new TextEncoder();
    tx.write(encoder.encode("chunk1-"));
    tx.write(encoder.encode("chunk2"));
    await tx.close();

    await client.send(rx);
    await new Promise((r) => setTimeout(r, 50));

    expect(received.toString()).toBe("chunk1-chunk2");
    client[Symbol.dispose]();
  });
});

describe("Integration: bound TCP Socket Connect", () => {
  test("preserves the explicitly bound local address", async () => {
    const server = net.createServer();
    const accepted = new Promise((resolve) => {
      server.once("connection", resolve);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const client = createIpv4Socket();
    client.bind(ipv4LocalAddress);
    const boundAddress = client.getLocalAddress();

    try {
      await client.connect(makeIpAddress("ipv4", "127.0.0.1", server.address().port));
      const peer = await accepted;
      expect(client.getLocalAddress()).toStrictEqual(boundAddress);
      peer.destroy();
    } finally {
      client[Symbol.dispose]();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("keeps the port of an IPv6 wildcard bind across connect", async () => {
    const server = net.createServer();
    const accepted = new Promise((resolve) => {
      server.once("connection", resolve);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "::1", port: 0, ipv6Only: true }, resolve);
    });

    const client = createIpv6Socket();
    client.bind(makeIpAddress("ipv6", "::", 0));
    const boundAddress = client.getLocalAddress();
    expect(boundAddress.val.port).not.toBe(0);

    try {
      await client.connect(makeIpAddress("ipv6", "::1", server.address().port));
      const peer = await accepted;
      const connectedAddress = client.getLocalAddress();
      expect(connectedAddress.val.port).toBe(boundAddress.val.port);
      expect(connectedAddress.val.address).toStrictEqual([0, 0, 0, 0, 0, 0, 0, 1]);
      expect(peer.remotePort).toBe(boundAddress.val.port);
      peer.destroy();
    } finally {
      client[Symbol.dispose]();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Integration: cancelled TCP Socket Connect", () => {
  // An address that nobody answers at, or that the system refuses at once
  const silentAddress = makeIpAddress("ipv4", "192.0.2.1", 81);

  test("a cancelled connect ends", async () => {
    const client = createIpv4Socket();
    try {
      const connected = client.connect(silentAddress);
      connected[Symbol.dispose]();
      await expect(connected).rejects.toThrow();
    } finally {
      client[Symbol.dispose]();
    }
  });

  test("a cancelled connect of a bound socket ends", async () => {
    const client = createIpv4Socket();
    try {
      client.bind(ipv4LocalAddress);
      const connected = client.connect(silentAddress);
      connected[Symbol.dispose]();
      await expect(connected).rejects.toThrow();
    } finally {
      client[Symbol.dispose]();
    }
  });

  test("a connect cancelled after the socket began to connect ends", async () => {
    const client = createIpv4Socket();
    try {
      const connected = client.connect(silentAddress);
      connected.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      connected[Symbol.dispose]();
      await expect(connected).rejects.toThrow();
    } finally {
      client[Symbol.dispose]();
    }
  });

  test("closing the socket ends a connect", async () => {
    const client = createIpv4Socket();
    const connected = client.connect(silentAddress);
    client[Symbol.dispose]();
    await expect(connected).rejects.toThrow();
  });

  test("a refused second connect does not end the first when it is cancelled", async () => {
    const peers = [];
    const server = net.createServer((peer) => peers.push(peer));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = makeIpAddress("ipv4", "127.0.0.1", server.address().port);

    const client = createIpv4Socket();
    try {
      const first = client.connect(address);
      const second = client.connect(address);
      second[Symbol.dispose]?.();
      await expect(second).rejects.toMatchObject({ payload: { tag: "invalid-state" } });
      await expect(first).resolves.toBeUndefined();
    } finally {
      client[Symbol.dispose]();
      for (const peer of peers) {
        peer.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Integration: TCP Socket Errors", () => {
  test("a reset after connect does not terminate the socket worker", async () => {
    let resetPeer;
    const accepted = new Promise((resolve) => {
      resetPeer = resolve;
    });
    const server = net.createServer({ allowHalfOpen: true }, resetPeer);

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const client = createIpv4Socket();
    const address = makeIpAddress("ipv4", "127.0.0.1", server.address().port);

    try {
      await client.connect(address);
      const peer = await accepted;
      const [, receiveResult] = client.receive();

      peer.resetAndDestroy();
      await expect(receiveResult.read()).rejects.toThrow();

      // A late error from a completed connect must not become an unhandled
      // rejection that terminates the shared resource worker.
      const replacement = createIpv4Socket();
      expect(() => replacement.bind(ipv4LocalAddress)).not.toThrow();
      replacement[Symbol.dispose]();
    } finally {
      client[Symbol.dispose]();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
