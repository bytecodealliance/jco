import { once } from "node:events";

import { Router } from "../workers/resource-worker.js";
import {
  serializeIpAddress,
  makeIpAddress,
  ipAddressConflict,
  isLoopbackIpAddress,
} from "../sockets/address.js";

import dgram from "node:dgram";

const sockets = new Map<any, any>();
// Unique IDs for sockets
let NEXT_SOCKET_ID = 0n;

export function noLookup(ip, _opts, cb) {
  cb(null, ip);
}

Router()
  .beforeAll((msg) => {
    if (msg.op !== "udp-create" && !sockets.has(msg.socketId)) {
      throw new Error("Invalid socket ID");
    }
  })
  .op("udp-create", handleCreate)
  .op("udp-bind", handleBind)
  .op("udp-connect", handleConnect)
  .op("udp-disconnect", handleDisconnect)
  .op("udp-send", handleSend)
  .op("udp-receive", handleReceive)
  .op("udp-cancel-receive", handleCancelReceive)
  .op("udp-return-datagram", handleReturnDatagram)
  .op("udp-get-local-address", handleGetLocal)
  .op("udp-set-unicast-hop-limit", handleSetHop)
  .op("udp-recv-buffer-size", handleRecvBuffer)
  .op("udp-send-buffer-size", handleSendBuffer)
  .op("udp-dispose", handleDispose);

function handleCreate({ family }) {
  const socketId = NEXT_SOCKET_ID++;
  const socket: any = {
    family,
    connected: null,
    localAddress: null,
    receiveQueue: [],
    // Receives that wait for a datagram, oldest first
    receivers: [],
  };
  socket.udp = createSocket(socket);
  sockets.set(socketId, socket);

  return { socketId };
}

function createSocket(socket) {
  const type = socket.family === "ipv6" ? "udp6" : "udp4";
  const ipv6Only = socket.family === "ipv6";
  const udp = dgram.createSocket({
    type,
    ipv6Only,
    reuseAddr: false,
    lookup: noLookup,
  });

  udp.on("message", (msg, rinfo) => {
    const datagram = {
      data: msg,
      remoteAddress: makeIpAddress(socket.family, rinfo.address, rinfo.port),
    };
    const receiver = socket.receivers.shift();
    if (receiver) {
      receiver.resolve(datagram);
    } else {
      socket.receiveQueue.push(datagram);
    }
  });
  udp.on("error", (err) => rejectReceivers(socket, err));
  return udp;
}

async function handleBind({ socketId, localAddress }) {
  const socket = sockets.get(socketId);
  const hasConflict = [...sockets].some(
    ([id, { localAddress: boundAddress }]) =>
      id !== socketId && boundAddress && ipAddressConflict(boundAddress, localAddress),
  );

  if (hasConflict) {
    const err = new Error("EADDRINUSE") as NodeJS.ErrnoException;
    err.code = "EADDRINUSE";
    throw err;
  }

  const addr = serializeIpAddress(localAddress);
  const port = localAddress.val.port;

  const onListening = once(socket.udp, "listening");
  const onError = once(socket.udp, "error").then(([err]) => {
    throw err;
  });

  socket.udp.bind(port, addr);

  await Promise.race([onListening, onError]);
  const boundAddr = socket.udp.address();
  socket.localAddress = makeIpAddress(socket.family, boundAddr.address, boundAddr.port);
}

async function handleConnect({ socketId, remoteAddress }) {
  const socket = sockets.get(socketId);
  const preserveLocalAddress =
    socket.connected &&
    socket.localAddress &&
    isLoopbackIpAddress(socket.connected) &&
    isLoopbackIpAddress(remoteAddress);

  if (socket.connected) {
    const localAddress = preserveLocalAddress ? socket.localAddress : null;
    await new Promise<void>((resolve) => socket.udp.close(resolve));
    socket.udp = createSocket(socket);
    if (localAddress) {
      await handleBind({ socketId, localAddress });
    } else {
      socket.localAddress = null;
    }
  }

  const addr = serializeIpAddress(remoteAddress);
  const port = remoteAddress.val.port;

  await new Promise<void>((resolve, reject) => {
    socket.udp.connect(port, addr, (err) => (err ? reject(err) : resolve()));
  });
  const boundAddr = socket.udp.address();
  socket.localAddress = makeIpAddress(socket.family, boundAddr.address, boundAddr.port);
  socket.connected = remoteAddress;
}

function handleDisconnect({ socketId }) {
  const socket = sockets.get(socketId);
  socket.udp.disconnect();
  socket.connected = null;
}

async function handleSend({ socketId, data, remoteAddress }) {
  const socket = sockets.get(socketId);
  const isConnected = socket.connected != null;

  await new Promise<void>((resolve, reject) => {
    if (isConnected) {
      socket.udp.send(data, (err) => (err ? reject(err) : resolve()));
    } else {
      const addr = serializeIpAddress(remoteAddress);
      const port = remoteAddress.val.port;

      socket.udp.send(data, port, addr, (err) => (err ? reject(err) : resolve()));
    }
  });

  const boundAddr = socket.udp.address();
  socket.localAddress = makeIpAddress(socket.family, boundAddr.address, boundAddr.port);
}

/**
 * Hands out the oldest queued datagram, or waits for the next one.
 *
 * @param {object} message - The socket's ID, and the ID that cancels this receive
 * @returns The datagram, or a promise of it
 */
function handleReceive({ socketId, receiveId }) {
  const socket = sockets.get(socketId);
  const datagram = socket.receiveQueue.shift();
  return (
    datagram ??
    new Promise((resolve, reject) => {
      socket.receivers.push({ receiveId, resolve, reject });
    })
  );
}

/**
 * Ends a receive that the guest cancelled, so that it takes no datagram.
 *
 * @param {object} message - The socket's ID and the receive's ID
 */
function handleCancelReceive({ socketId, receiveId }) {
  const { receivers } = sockets.get(socketId);
  const index = receivers.findIndex((receiver) => receiver.receiveId === receiveId);
  if (index !== -1) {
    const [receiver] = receivers.splice(index, 1);
    receiver.reject(new Error("receive cancelled"));
  }
}

/**
 * Takes back the datagram of a receive that finished before its cancellation arrived. It was the
 * oldest one, so the next receive gets it.
 *
 * @param {object} message - The socket's ID and the datagram
 */
function handleReturnDatagram({ socketId, datagram }) {
  const socket = sockets.get(socketId);
  const receiver = socket.receivers.shift();
  if (receiver) {
    receiver.resolve(datagram);
  } else {
    socket.receiveQueue.unshift(datagram);
  }
}

/**
 * Fails every receive that waits on a socket.
 *
 * @param {object} socket - The worker's socket
 * @param {Error} err - The reason
 */
function rejectReceivers(socket, err) {
  for (const receiver of socket.receivers.splice(0)) {
    receiver.reject(err);
  }
}

function handleGetLocal({ socketId }) {
  const socket = sockets.get(socketId);
  const addr = socket.udp.address();
  return makeIpAddress(socket.family, addr.address, addr.port);
}

function handleSetHop({ socketId, value }) {
  const socket = sockets.get(socketId);
  socket.udp.setTTL(value);
}

function handleRecvBuffer({ socketId }) {
  const socket = sockets.get(socketId);
  return BigInt(socket.udp.getRecvBufferSize());
}

function handleSendBuffer({ socketId }) {
  const socket = sockets.get(socketId);
  return BigInt(socket.udp.getSendBufferSize());
}

function handleDispose({ socketId }) {
  const socket = sockets.get(socketId);
  socket.udp.close();
  sockets.delete(socketId);
  rejectReceivers(socket, new Error("socket closed"));
}
