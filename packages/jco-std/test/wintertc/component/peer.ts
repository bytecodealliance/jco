/**
 * The Node peer: an HTTP server the driver starts for each test component, which the component
 * reaches with `fetch` (over wasmtime's `wasi:http/client`). It gives the in-component tests what
 * the component can't provide itself:
 *
 * - `POST /subtle`: calls Node's `crypto.subtle`, for interoperability checks. The body is
 *   `{ method, args }`; bytes are `{ "$b": base64 }` and Node keys `{ "$k": id }` (kept here
 *   between calls), in both directions.
 * - `POST /zlib/<function>`: runs a `node:zlib` sync function (such as `gzipSync`) on the body.
 * - `POST /script/<id>`: sets the replies for the requests to `/s/<id>/…`, which are answered in
 *   order and recorded; `GET /seen/<id>` returns the recorded requests. A reply is
 *   `{ status, headers, body, hang, keepOpen }`: `hang` never answers, `keepOpen` sends the body
 *   but never ends it.
 *
 * - `GET /output/<stdout|stderr>?start=<marker>&end=<marker>`: what the component wrote to that
 *   stream between the line containing `start` and the line containing `end`, waiting (up to five
 *   seconds) for `end` to arrive. The driver feeds the component's output in with `appendOutput`.
 *
 * The server listens on two ports, so that tests have two origins (`WINTERTC_PEER` and
 * `WINTERTC_PEER_OTHER`).
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import * as zlib from "node:zlib";

/** A scripted reply. */
interface ScriptedReply {
  status: number;
  headers?: [string, string][];
  body?: string | null;
  /** Never answer. */
  hang?: boolean;
  /** Send the headers and body, but never end the response. */
  keepOpen?: boolean;
}

/** A request recorded for a script. */
interface SeenRequest {
  method: string;
  /** Path and query, without the `/s/<id>` prefix. */
  path: string;
  /** The port it arrived on. */
  port: number;
  headers: [string, string][];
  body: string;
}

/** Transport headers that tests don't compare. */
const TRANSPORT_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

/** A running peer. */
export interface Peer {
  /** Environment variables for the component: `WINTERTC_PEER` and `WINTERTC_PEER_OTHER`. */
  env: Record<string, string>;
  /** Record output of the component, for `/output`. */
  appendOutput(target: "stdout" | "stderr", text: string): void;
  /** Stop the server and drop open connections. */
  close(): Promise<void>;
}

/**
 * Read a request body.
 *
 * @param request - The request.
 * @returns Its bytes.
 */
function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** Encodes and decodes values for `/subtle`, keeping Node's keys by id. */
class KeyTable {
  readonly #keys: Map<number, CryptoKey> = new Map();
  #nextId: number = 1;

  /**
   * Decode a value sent by the component.
   *
   * @param value - The JSON value.
   * @returns The value for Node.
   */
  decode(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.decode(item));
    }
    if (typeof value !== "object" || value === null) {
      return value;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.$b === "string") {
      return new Uint8Array(Buffer.from(record.$b, "base64"));
    }
    if (typeof record.$k === "number") {
      const key = this.#keys.get(record.$k);
      if (key === undefined) {
        throw new Error(`unknown key ${record.$k}`);
      }
      return key;
    }
    return Object.fromEntries(
      Object.entries(record).map(([name, item]) => [name, this.decode(item)]),
    );
  }

  /**
   * Encode a value from Node for the component.
   *
   * @param value - The value.
   * @returns The JSON value.
   */
  encode(value: unknown): unknown {
    if (value instanceof CryptoKey) {
      const id = this.#nextId++;
      this.#keys.set(id, value);
      return {
        $k: id,
        type: value.type,
        extractable: value.extractable,
        algorithm: value.algorithm,
        usages: value.usages,
      };
    }
    if (value instanceof ArrayBuffer) {
      return { $b: Buffer.from(value).toString("base64") };
    }
    if (ArrayBuffer.isView(value)) {
      return {
        $b: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64"),
      };
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.encode(item));
    }
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([name, item]) => [name, this.encode(item)]),
      );
    }
    return value;
  }
}

/**
 * Start the peer.
 *
 * @returns The running peer.
 */
export async function startPeer(): Promise<Peer> {
  const keys = new KeyTable();
  const scripts = new Map<string, ScriptedReply[]>();
  const seen = new Map<string, SeenRequest[]>();
  const sockets = new Set<Socket>();
  const output = { stdout: "", stderr: "" };
  /** Waiters for more output. */
  let outputWaiters: (() => void)[] = [];

  /**
   * The output between two marker lines, once the end marker has arrived.
   *
   * @param target - `stdout` or `stderr`.
   * @param start - Text on the line before the output.
   * @param end - Text on the line after the output.
   * @returns The output, or `null` if the end marker didn't arrive in time.
   */
  const capturedOutput = async (
    target: "stdout" | "stderr",
    start: string,
    end: string,
  ): Promise<string | null> => {
    const deadline = Date.now() + 5000;
    while (!output[target].includes(end)) {
      if (Date.now() > deadline) {
        return null;
      }
      await new Promise<void>((resolve) => {
        outputWaiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
    const text = output[target];
    const from = text.indexOf("\n", text.indexOf(start)) + 1;
    const to = text.lastIndexOf("\n", text.indexOf(end)) + 1;
    return text.slice(from, Math.max(from, to));
  };

  /**
   * Answer one request.
   *
   * @param request - The request.
   * @param response - The response.
   * @returns A promise that settles once handled.
   */
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = request.url ?? "/";
    const body = await readBody(request);
    const json = (status: number, value: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };

    // `crypto.subtle` calls.
    if (url === "/subtle" && request.method === "POST") {
      try {
        const { method, args } = JSON.parse(body.toString("utf8")) as {
          method: string;
          args: unknown[];
        };
        const subtle = globalThis.crypto.subtle as unknown as Record<
          string,
          (...values: unknown[]) => Promise<unknown>
        >;
        const fn = subtle[method];
        if (typeof fn !== "function") {
          throw new Error(`no crypto.subtle.${method}`);
        }
        const result = await fn.apply(globalThis.crypto.subtle, keys.decode(args) as unknown[]);
        json(200, { ok: keys.encode(result) });
      } catch (error) {
        json(200, {
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
      }
      return;
    }

    // The component's own output.
    const outputMatch = /^\/output\/(stdout|stderr)\?/.exec(url);
    if (outputMatch !== null) {
      const query = new URL(url, "http://peer").searchParams;
      const text = await capturedOutput(
        outputMatch[1] as "stdout" | "stderr",
        query.get("start") ?? "",
        query.get("end") ?? "",
      );
      json(
        text === null ? 504 : 200,
        text === null ? { error: "the end marker never arrived" } : { text },
      );
      return;
    }

    // `node:zlib` sync functions.
    const zlibMatch = /^\/zlib\/(\w+Sync)$/.exec(url);
    if (zlibMatch !== null && request.method === "POST") {
      const fn = (zlib as unknown as Record<string, unknown>)[zlibMatch[1] ?? ""];
      if (typeof fn !== "function") {
        json(404, { error: `no zlib.${zlibMatch[1] ?? ""}` });
        return;
      }
      try {
        const output = (fn as (input: Buffer) => Buffer)(body);
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(output);
      } catch (error) {
        json(500, { error: String(error) });
      }
      return;
    }

    // Scripted exchanges.
    const scriptMatch = /^\/script\/([\w-]+)$/.exec(url);
    if (scriptMatch !== null && request.method === "POST") {
      scripts.set(scriptMatch[1] ?? "", JSON.parse(body.toString("utf8")) as ScriptedReply[]);
      seen.set(scriptMatch[1] ?? "", []);
      json(200, { ok: true });
      return;
    }
    const seenMatch = /^\/seen\/([\w-]+)$/.exec(url);
    if (seenMatch !== null) {
      json(200, seen.get(seenMatch[1] ?? "") ?? []);
      return;
    }
    const exchangeMatch = /^\/s\/([\w-]+)(\/.*)?$/.exec(url);
    if (exchangeMatch !== null) {
      const id = exchangeMatch[1] ?? "";
      const headers: [string, string][] = [];
      for (let i = 0; i + 1 < request.rawHeaders.length; i += 2) {
        const name = request.rawHeaders[i] ?? "";
        if (!TRANSPORT_HEADERS.has(name.toLowerCase())) {
          headers.push([name, request.rawHeaders[i + 1] ?? ""]);
        }
      }
      seen.get(id)?.push({
        method: request.method ?? "",
        path: exchangeMatch[2] ?? "/",
        port: (request.socket.localPort ?? 0) as number,
        headers,
        body: body.toString("utf8"),
      });
      const reply = scripts.get(id)?.shift();
      if (reply === undefined) {
        json(599, { error: "no more replies" });
        return;
      }
      if (reply.hang === true) {
        return;
      }
      // `writeHead` takes the raw headers as one flat list of names and values.
      response.writeHead(reply.status, (reply.headers ?? []).flat());
      if (reply.keepOpen === true) {
        response.write(reply.body ?? "");
        return;
      }
      response.end(reply.body ?? undefined);
      return;
    }

    json(404, { error: `no route for ${request.method ?? ""} ${url}` });
  };

  /**
   * Start one server on a free port.
   *
   * @returns The server and its port.
   */
  const listen = async (): Promise<{ server: Server; port: number }> => {
    const server = createServer((request, response) => {
      handle(request, response).catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
    server.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
  };

  const primary = await listen();
  const other = await listen();
  return {
    env: {
      WINTERTC_PEER: `http://127.0.0.1:${primary.port}`,
      WINTERTC_PEER_OTHER: `http://127.0.0.1:${other.port}`,
    },
    appendOutput(target: "stdout" | "stderr", text: string): void {
      output[target] += text;
      const waiters = outputWaiters;
      outputWaiters = [];
      for (const wake of waiters) {
        wake();
      }
    },
    async close(): Promise<void> {
      for (const socket of sockets) {
        socket.destroy();
      }
      await Promise.all(
        [primary.server, other.server].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
    },
  };
}
