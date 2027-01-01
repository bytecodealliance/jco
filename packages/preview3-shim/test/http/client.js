import { TextDecoder, TextEncoder } from "node:util";
import http from "node:http";
import net from "node:net";

import { describe, test, expect, afterAll, beforeAll } from "vitest";

import {
  Fields,
  client,
  RequestOptions,
  Request,
  Response,
} from "@bytecodealliance/preview3-shim/http";

import { future } from "@bytecodealliance/preview3-shim/future";
import { stream, readableStreamFromIterator } from "@bytecodealliance/preview3-shim/stream";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

async function withTimeout(promise, ms) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function readResponseText(response) {
  const { rx } = future();
  const [body] = Response.consumeBody(response, rx);
  const reader = readableStreamFromIterator(body[Symbol.asyncIterator]()).getReader();
  let result = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return result;
    }
    result += DECODER.decode(value);
  }
}

describe("HttpClient Integration", () => {
  let server;
  let authority;
  const unanswered = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/error") {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "Server error" }));
        return;
      }

      if (req.url === "/delayed-first-byte") {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("ok");
        }, 200);
        return;
      }

      if (req.url === "/never") {
        unanswered.push(req);
        return;
      }

      if (req.url === "/endless-body") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("first");
        unanswered.push(req);
        return;
      }

      if (req.url === "/stalled-body") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("first");
        setTimeout(() => res.end(" rest"), 200);
        return;
      }

      if (req.url === "/reset-body") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("first");
        setTimeout(() => req.socket.resetAndDestroy(), 20);
        return;
      }

      if (req.url === "/early-response") {
        res.writeHead(200, { "Content-Type": "text/plain", "X-Test-Header": "early" });
        res.write("ready");
        req.on("end", () => res.end(" done"));
        req.resume();
        return;
      }

      res.setHeader("Content-Type", "application/json");
      res.setHeader("X-Test-Header", "test-value");
      res.statusCode = 200;

      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const responseBody = JSON.stringify({
          method: req.method,
          path: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
        res.end(responseBody);
      });
    });

    await new Promise((resolve) => {
      server.listen(0, function () {
        authority = `127.0.0.1:${this.address().port}`;
        resolve(null);
      });
    });
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const closes = (request) =>
    withTimeout(new Promise((resolve) => request.socket.once("close", resolve)), 2000);

  async function untilAsked() {
    while (unanswered.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return unanswered.pop();
  }

  function get(path) {
    const { tx, rx } = future();
    const [req] = Request.new(new Fields(), null, rx);
    req.setMethod("GET");
    req.setAuthority(authority);
    req.setPathWithQuery(path);
    tx.write(null);
    return client.send(req);
  }

  test("a cancelled request closes its connection", async () => {
    const sent = get("/never");
    const closed = closes(await untilAsked());
    sent[Symbol.dispose]();
    await expect(sent).rejects.toThrow();
    await closed;
  });

  test("a request cancelled after its response began closes its connection", async () => {
    const sent = get("/endless-body");
    const closed = closes(await untilAsked());
    await sent;
    sent[Symbol.dispose]();
    await closed;
  });

  test("a body dropped while a read waits closes its connection", async () => {
    const sent = get("/endless-body");
    const closed = closes(await untilAsked());
    const { rx } = future();
    const [body, trailers] = Response.consumeBody(await sent, rx);
    // A guest reads the body through its iterator and drops it with `return()`.
    const chunks = body[Symbol.asyncIterator]();
    expect((await chunks.next()).done).toBe(false);

    const waiting = chunks.next();
    await chunks.return();
    await expect(waiting).resolves.toMatchObject({ done: true });
    await closed;
    await expect(trailers.read()).rejects.toMatchObject({
      payload: { tag: "connection-terminated" },
    });
  });

  test("the trailers of a body closed before its end fail", async () => {
    const sent = get("/endless-body");
    const closed = closes(await untilAsked());
    const { rx } = future();
    const [body, trailers] = Response.consumeBody(await sent, rx);
    body.close();
    await closed;
    await expect(trailers.read()).rejects.toMatchObject({
      payload: { tag: "connection-terminated" },
    });
  });

  test("makes a GET request", async () => {
    const headers = new Fields();
    headers.append("accept", ENCODER.encode("application/json"));

    const { tx: trailersTx, rx: trailersRx } = future();
    const [req] = Request.new(headers, null, trailersRx);

    req.setMethod("GET");
    req.setAuthority(authority);
    req.setPathWithQuery("/test");

    trailersTx.write(null);

    const response = await client.send(req);
    expect(response.getStatusCode()).toBe(200);

    const responseHeaders = response.getHeaders();
    const checkHeader = (name, expectedValue) => {
      const entry = responseHeaders.copyAll().find(([k]) => k === name);
      const value = entry ? entry[1] : undefined;
      expect(value).toEqual(ENCODER.encode(expectedValue));
    };

    checkHeader("content-type", "application/json");
    checkHeader("x-test-header", "test-value");

    const { rx: resRx2 } = future();
    const [body] = Response.consumeBody(response, resRx2);
    const stream = readableStreamFromIterator(body[Symbol.asyncIterator]());
    const reader = stream.getReader();
    let result = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      result += new TextDecoder().decode(value);
    }

    const data = JSON.parse(result);
    expect(data.method).toBe("GET");
    expect(data.path).toBe("/test");
  });

  test("makes a POST request with body", async () => {
    const headers = new Fields();
    headers.append("content-type", ENCODER.encode("application/json"));

    const { tx: bodyTx, rx: bodyRx } = stream();
    const { tx: trailersTx, rx: trailersRx } = future();

    const [req] = Request.new(headers, bodyRx, trailersRx);
    req.setMethod("POST");
    req.setAuthority(authority);
    req.setPathWithQuery("/submit");

    const requestData = JSON.stringify({
      name: "Test User",
      email: "test@example.com",
    });

    const responsePromise = client.send(req);

    await bodyTx.write(Buffer.from(requestData));
    await bodyTx.close();
    await trailersTx.write(null);

    const response = await responsePromise;
    expect(response.getStatusCode()).toBe(200);

    const { rx: resRx2 } = future();
    const [body] = Response.consumeBody(response, resRx2);
    const reader = readableStreamFromIterator(body[Symbol.asyncIterator]()).getReader();
    let result = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      result += new TextDecoder().decode(value);
    }

    const data = JSON.parse(result);
    expect(data.method).toBe("POST");
    expect(data.path).toBe("/submit");
    expect(data.body).toBe(requestData);
  });

  test("sends a GET request body when provided", async () => {
    const headers = new Fields();
    headers.append("content-type", ENCODER.encode("text/plain"));
    headers.append("content-length", ENCODER.encode("14"));

    const { tx: bodyTx, rx: bodyRx } = stream();
    const { tx: trailersTx, rx: trailersRx } = future();

    const [req] = Request.new(headers, bodyRx, trailersRx);
    req.setMethod("GET");
    req.setAuthority(authority);
    req.setPathWithQuery("/get-body");

    const responsePromise = client.send(req);
    await bodyTx.write(Buffer.from("hello from get"));
    await bodyTx.close();
    await trailersTx.write(null);

    const response = await responsePromise;
    expect(response.getStatusCode()).toBe(200);

    const data = JSON.parse(await readResponseText(response));
    expect(data.method).toBe("GET");
    expect(data.path).toBe("/get-body");
    expect(data.body).toBe("hello from get");
  });

  test("client.send resolves before request body stream closes", async () => {
    const headers = new Fields();
    headers.append("content-type", ENCODER.encode("text/plain"));

    const { tx: bodyTx, rx: bodyRx } = stream();
    const { tx: trailersTx, rx: trailersRx } = future();

    const [req, transmit] = Request.new(headers, bodyRx, trailersRx);
    req.setMethod("POST");
    req.setAuthority(authority);
    req.setPathWithQuery("/early-response");

    let transmitted = false;
    const transmitResult = transmit.read().then((result) => {
      transmitted = true;
      return result;
    });

    const responsePromise = client.send(req);
    await bodyTx.write(Buffer.from("partial"));

    let response;
    try {
      response = await withTimeout(responsePromise, 1_000);
      expect(response.getStatusCode()).toBe(200);
      expect(transmitted).toBe(false);
    } finally {
      await bodyTx.close().catch(() => {});
      await trailersTx.write(null).catch(() => {});
    }

    await expect(withTimeout(transmitResult, 1_000)).resolves.toEqual({
      tag: "ok",
      val: undefined,
    });
    expect(await readResponseText(response)).toBe("ready done");
  });

  test("request transmission future reports trailer errors", async () => {
    const headers = new Fields();
    headers.append("content-type", ENCODER.encode("text/plain"));

    const { tx: bodyTx, rx: bodyRx } = stream();
    const { tx: trailersTx, rx: trailersRx } = future();

    const [req, transmit] = Request.new(headers, bodyRx, trailersRx);
    req.setMethod("POST");
    req.setAuthority(authority);
    req.setPathWithQuery("/error");

    const response = await client.send(req);
    expect(response.getStatusCode()).toBe(500);

    await bodyTx.close();
    await trailersTx.write({ tag: "err", val: { tag: "HTTP-protocol-error" } });

    await expect(withTimeout(transmit.read(), 1_000)).resolves.toEqual({
      tag: "err",
      val: { tag: "HTTP-protocol-error" },
    });
  });

  test("request transmission future reports content-length mismatches", async () => {
    const sendWithBody = async (contentLength, body) => {
      const headers = new Fields();
      headers.append("content-length", ENCODER.encode(String(contentLength)));

      const { tx: bodyTx, rx: bodyRx } = stream();
      const { tx: trailersTx, rx: trailersRx } = future();

      const [req, transmit] = Request.new(headers, bodyRx, trailersRx);
      req.setMethod("POST");
      req.setAuthority(authority);
      req.setPathWithQuery("/error");

      const responsePromise = client.send(req);
      await bodyTx.write(Buffer.from(body));
      await bodyTx.close();
      await trailersTx.write(null).catch(() => {});
      await responsePromise.catch(() => {});

      return transmit.read();
    };

    await expect(withTimeout(sendWithBody(11, "msg"), 1_000)).resolves.toEqual({
      tag: "err",
      val: { tag: "HTTP-request-body-size", val: 3n },
    });

    await expect(withTimeout(sendWithBody(11, "more than 11 bytes"), 1_000)).resolves.toEqual({
      tag: "err",
      val: { tag: "HTTP-request-body-size", val: 18n },
    });
  });

  test("handles server errors properly", async () => {
    const headers = new Fields();
    const { tx: trailersTx, rx: trailersRx } = future();

    const [req] = Request.new(headers, null, trailersRx);
    req.setMethod("GET");
    req.setAuthority(authority);
    req.setPathWithQuery("/error");

    await trailersTx.write(null);

    const response = await client.send(req);
    expect(response.getStatusCode()).toBe(500);

    const { rx: resRx2 } = future();
    const [body] = Response.consumeBody(response, resRx2);
    const stream = readableStreamFromIterator(body[Symbol.asyncIterator]());
    const reader = stream.getReader();
    let result = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      result += new TextDecoder().decode(value);
    }

    const data = JSON.parse(result);
    expect(data.error).toBe("Server error");
  });

  test("handles client errors", async () => {
    const headers = new Fields();
    const { tx: trailersTx, rx: trailersRx } = future();

    const [req] = Request.new(headers, null, trailersRx);
    req.setMethod("GET");

    await trailersTx.write(null);

    await expect(client.send(req)).rejects.toThrow("Request.authority must be set");
  });

  async function sendWithOptions(path, configure, { scheme, target = authority } = {}) {
    const headers = new Fields();
    const { tx: trailersTx, rx: trailersRx } = future();

    const opts = new RequestOptions();
    configure(opts);

    const [req] = Request.new(headers, null, trailersRx, opts);
    req.setMethod("GET");
    if (scheme) {
      req.setScheme(scheme);
    }
    req.setAuthority(target);
    req.setPathWithQuery(path);

    await trailersTx.write(null);

    return client.send(req);
  }

  test("first-byte timeout reports connection-read-timeout", async () => {
    const send = sendWithOptions("/delayed-first-byte", (opts) => {
      opts.setFirstByteTimeout(1_000_000n); // 1 ms
      opts.setBetweenBytesTimeout(1_000_000n); // 1 ms
    });

    await expect(send).rejects.toThrow(/connection-read-timeout/);
  });

  test("first-byte timeout is reported as a read timeout alongside a connect timeout", async () => {
    const send = sendWithOptions("/delayed-first-byte", (opts) => {
      opts.setConnectTimeout(10_000_000_000n); // 10 s
      opts.setFirstByteTimeout(20_000_000n); // 20 ms
    });

    await expect(send).rejects.toThrow(/connection-read-timeout/);
  });

  test("connect timeout does not bound the wait for the first byte", async () => {
    const response = await sendWithOptions("/delayed-first-byte", (opts) => {
      opts.setConnectTimeout(50_000_000n); // 50 ms, less than the server's 200 ms delay
    });

    expect(response.getStatusCode()).toBe(200);
    await expect(readResponseText(response)).resolves.toBe("ok");
  });

  test("between-bytes timeout reports connection-read-timeout", async () => {
    const response = await sendWithOptions("/stalled-body", (opts) => {
      opts.setBetweenBytesTimeout(20_000_000n); // 20 ms
    });

    expect(response.getStatusCode()).toBe(200);

    const { rx } = future();
    const [, trailers] = Response.consumeBody(response, rx);
    await expect(trailers.read()).rejects.toThrow(/connection-read-timeout/);
  });

  test("the worker keeps serving after a between-bytes timeout", async () => {
    const stalled = await sendWithOptions("/stalled-body", (opts) => {
      opts.setBetweenBytesTimeout(20_000_000n); // 20 ms
    });
    const { rx } = future();
    const [, trailers] = Response.consumeBody(stalled, rx);
    await expect(trailers.read()).rejects.toThrow(/connection-read-timeout/);

    const response = await withTimeout(
      sendWithOptions("/delayed-first-byte", () => {}),
      5000,
    );
    await expect(readResponseText(response)).resolves.toBe("ok");
  });

  test("a connection reset in the body fails the body, not the worker", async () => {
    const reset = await sendWithOptions("/reset-body", () => {});
    expect(reset.getStatusCode()).toBe(200);
    const { rx } = future();
    const [, trailers] = Response.consumeBody(reset, rx);
    await expect(trailers.read()).rejects.toThrow();

    const response = await withTimeout(
      sendWithOptions("/delayed-first-byte", () => {}),
      5000,
    );
    await expect(readResponseText(response)).resolves.toBe("ok");
  });

  test("connect timeout covers the TLS handshake", async () => {
    // Accepts TCP connections but never answers the TLS handshake.
    const sockets = new Set();
    const silent = net.createServer((socket) => sockets.add(socket));
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
    try {
      const send = sendWithOptions(
        "/",
        (opts) => {
          opts.setConnectTimeout(50_000_000n); // 50 ms
          opts.setFirstByteTimeout(10_000_000_000n); // 10 s
        },
        { scheme: { tag: "HTTPS" }, target: `127.0.0.1:${silent.address().port}` },
      );
      await expect(withTimeout(send, 5000)).rejects.toThrow(/connection-timeout/);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => silent.close(resolve));
    }
  });
});
