/**
 * In-component access to the Node peer that the driver starts (see `peer.ts`): its URLs, Node's
 * `crypto.subtle` and `node:zlib`, scripted HTTP exchanges for `fetch` tests, and the component's
 * own stdout and stderr.
 *
 * Every call goes through `fetch`, so tests that import this module test `fetch` too.
 */
import { getEnvironment } from "wasi:cli/environment@0.3.0";

import { atob, btoa } from "../../../src/wintertc/base64.js";
import { console, flushOutput } from "../../../src/wintertc/console.js";
import { fetch } from "../../../src/wintertc/fetch.js";

/**
 * An environment variable of the component.
 *
 * @param name - Its name.
 * @returns Its value.
 * @throws `Error` when it isn't set.
 */
function env(name: string): string {
  for (const [key, value] of getEnvironment()) {
    if (key === name) {
      return value;
    }
  }
  throw new Error(`${name} is not set; run this test through the component driver`);
}

/**
 * The peer's base URL (no trailing slash).
 *
 * @param origin - `"primary"`, or `"other"` for the second port (a different origin).
 * @returns The URL, such as `http://127.0.0.1:1234`.
 */
export function peerUrl(origin: "primary" | "other" = "primary"): string {
  return env(origin === "other" ? "WINTERTC_PEER_OTHER" : "WINTERTC_PEER");
}

/**
 * Base64 of some bytes.
 *
 * @param bytes - The bytes.
 * @returns Their base64.
 */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Bytes from base64.
 *
 * @param text - The base64.
 * @returns The bytes.
 */
function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** A Node `CryptoKey`, held by the peer. */
export class NodeKey {
  readonly id: number;
  readonly type: string;
  readonly extractable: boolean;
  readonly algorithm: unknown;
  readonly usages: string[];

  /**
   * @param id - The peer's id for the key.
   * @param type - `"secret"`, `"public"` or `"private"`.
   * @param extractable - Whether it can be exported.
   * @param algorithm - Its algorithm.
   * @param usages - Its usages.
   */
  constructor(
    id: number,
    type: string,
    extractable: boolean,
    algorithm: unknown,
    usages: string[],
  ) {
    this.id = id;
    this.type = type;
    this.extractable = extractable;
    this.algorithm = algorithm;
    this.usages = usages;
  }
}

/**
 * Encode a value for the peer: bytes as `{ $b }`, Node keys as `{ $k }`.
 *
 * @param value - The value.
 * @returns The JSON value.
 */
function encode(value: unknown): unknown {
  if (value instanceof NodeKey) {
    return { $k: value.id };
  }
  if (value instanceof ArrayBuffer) {
    return { $b: toBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return { $b: toBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
  }
  if (Array.isArray(value)) {
    return value.map(encode);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, encode(item)]));
  }
  return value;
}

/**
 * Decode a value from the peer: `{ $b }` as an `ArrayBuffer`, `{ $k }` as a `NodeKey`.
 *
 * @param value - The JSON value.
 * @returns The value.
 */
function decode(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decode);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.$b === "string") {
    return fromBase64(record.$b).buffer;
  }
  if (typeof record.$k === "number") {
    return new NodeKey(
      record.$k,
      String(record.type),
      record.extractable === true,
      record.algorithm,
      record.usages as string[],
    );
  }
  return Object.fromEntries(Object.entries(record).map(([name, item]) => [name, decode(item)]));
}

/**
 * Call a method of Node's `crypto.subtle`.
 *
 * @param method - The method, such as `"sign"`.
 * @param args - Its arguments; Node keys are `NodeKey`s.
 * @returns Its result; `ArrayBuffer`s, `NodeKey`s, JWKs and key pairs come back as such.
 */
async function callSubtle(method: string, args: unknown[]): Promise<unknown> {
  const response = await fetch(`${peerUrl()}/subtle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, args: encode(args) }),
  });
  const reply = JSON.parse(await response.text()) as { ok?: unknown; error?: string };
  if (reply.error !== undefined) {
    throw new Error(`Node's crypto.subtle.${method} failed: ${reply.error}`);
  }
  return decode(reply.ok);
}

/**
 * Node's `crypto.subtle`, called through the peer. Typed as the DOM's `SubtleCrypto`; its keys are
 * `NodeKey`s, which only this object accepts.
 */
export const nodeSubtle: globalThis.SubtleCrypto = new Proxy(
  {},
  {
    get(_target, method): unknown {
      return typeof method === "string"
        ? (...args: unknown[]) => callSubtle(method, args)
        : undefined;
    },
  },
) as globalThis.SubtleCrypto;

/**
 * Run a `node:zlib` sync function in the peer.
 *
 * @param fn - The function, such as `"gzipSync"`.
 * @param input - Its input.
 * @returns Its output.
 */
export async function nodeZlib(fn: string, input: Uint8Array): Promise<Uint8Array> {
  const response = await fetch(`${peerUrl()}/zlib/${fn}`, { method: "POST", body: input });
  if (response.status !== 200) {
    throw new Error(`zlib.${fn} failed: ${await response.text()}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/** A scripted reply for an exchange with the peer. */
export interface ScriptedReply {
  status: number;
  headers?: [string, string][];
  body?: string | null;
  /** Never answer. */
  hang?: boolean;
  /** Send the body but never end it. */
  keepOpen?: boolean;
}

/** A request the peer recorded. */
export interface SeenRequest {
  method: string;
  /** Path and query, relative to the script's base URL. */
  path: string;
  /** Whether it arrived at the other origin. */
  port: number;
  /** Request headers, without transport headers (`host`, `content-length`, …). */
  headers: [string, string][];
  body: string;
}

/** Counts scripts, for unique ids. */
let scriptCount = 0;

/** A scripted exchange: requests under `base` are answered from `replies` and recorded. */
export class Script {
  readonly id: string;

  /**
   * @param id - The script's id.
   */
  constructor(id: string) {
    this.id = id;
  }

  /**
   * The base URL of the script's exchanges.
   *
   * @param origin - Which of the peer's two origins.
   * @returns The URL, without a trailing slash.
   */
  base(origin: "primary" | "other" = "primary"): string {
    return `${peerUrl(origin)}/s/${this.id}`;
  }

  /**
   * The requests recorded so far.
   *
   * @returns The requests, in order.
   */
  async seen(): Promise<SeenRequest[]> {
    const response = await fetch(`${peerUrl()}/seen/${this.id}`);
    return JSON.parse(await response.text()) as SeenRequest[];
  }
}

/**
 * Start a scripted exchange with the peer.
 *
 * @param replies - The replies, in order, or a function that makes them from the script (for
 *   replies that refer to its URLs).
 * @returns The script.
 */
export async function script(
  replies: ScriptedReply[] | ((script: Script) => ScriptedReply[]),
): Promise<Script> {
  const created = new Script(`script-${++scriptCount}`);
  const response = await fetch(`${peerUrl()}/script/${created.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(typeof replies === "function" ? replies(created) : replies),
  });
  await response.text();
  return created;
}

/** What the component wrote to stdout and stderr. */
export interface CapturedOutput {
  stdout: string;
  stderr: string;
}

/** Counts captures, for unique markers. */
let captureCount = 0;

/**
 * Run `fn` and return what it wrote to the component's real stdout and stderr, as the driver
 * received them. The output is bracketed by marker lines written with `console`, flushed with
 * `flushOutput()`, and read back from the peer, which sees the component's output as it arrives.
 * The marker lines themselves are left out.
 *
 * @param fn - Writes output (for example with `console`); may be async.
 * @returns The output written to each stream.
 */
export async function captureOutput(fn: () => unknown): Promise<CapturedOutput> {
  const id = ++captureCount;
  const start = `##capture-start-${id}##`;
  const end = `##capture-end-${id}##`;
  console.log(start);
  console.error(start);
  try {
    await fn();
  } finally {
    console.log(end);
    console.error(end);
    await flushOutput();
  }
  const read = async (target: "stdout" | "stderr"): Promise<string> => {
    const query = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
    const response = await fetch(`${peerUrl()}/output/${target}?${query}`);
    const reply = JSON.parse(await response.text()) as { text?: string; error?: string };
    if (reply.text === undefined) {
      throw new Error(`no ${target} captured: ${reply.error ?? ""}`);
    }
    return reply.text;
  };
  return { stdout: await read("stdout"), stderr: await read("stderr") };
}
