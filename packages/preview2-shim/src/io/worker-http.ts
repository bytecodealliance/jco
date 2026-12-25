import { createReadableStream, getStreamOrThrow } from "./worker-thread.js";
import type { Agent as HttpAgent, ClientRequest, IncomingMessage } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import { HTTP_SERVER_INCOMING_HANDLER } from "./calls.js";

const require = createRequire(import.meta.url);

const agentOptions = {
    keepAlive: true,
};

// `node:http` and `node:https` are loaded when a component first uses HTTP,
// not while the worker starts: the main thread waits on the worker for its
// first answer, whatever that call is. They are loaded with `require` because
// importing `node:http` as an ES module reads every export, including lazy
// ones that load the WebSocket client bundled with Node.js.
let httpModule: typeof import("node:http") | undefined;
let httpsModule: typeof import("node:https") | undefined;
let httpAgent: HttpAgent | undefined;
let httpsAgent: HttpsAgent | undefined;

/**
 * @returns `node:http`
 */
function getHttp(): typeof import("node:http") {
    return (httpModule ??= require("node:http"));
}

/**
 * @returns `node:https`
 */
function getHttps(): typeof import("node:https") {
    return (httpsModule ??= require("node:https"));
}

const DEFAULT_HTTP_TIMEOUT_NS = 600_000_000_000n;

/** Largest delay `setTimeout` accepts; larger values fire immediately. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function timerDelayMs(durationNs: bigint): number {
    return Math.min(Number(durationNs / 1_000_000n), MAX_TIMER_DELAY_MS);
}

/**
 * Fail a response body that stalls.
 *
 * The timer only runs while the body has no buffered bytes, so a guest that is
 * slow to read what has already arrived does not time out.
 *
 * @param res - response whose body is watched
 * @param firstByteMs - time allowed for the first bytes of the body
 * @param betweenBytesMs - time allowed for each later wait
 */
function enforceBodyTimeouts(
    res: IncomingMessage,
    firstByteMs: number,
    betweenBytesMs: number,
): void {
    let timer: NodeJS.Timeout | undefined;
    const stop = () => clearTimeout(timer);
    const start = (delayMs: number) => {
        stop();
        timer = setTimeout(() => {
            res.destroy(new Error("between-bytes-timeout"));
        }, delayMs);
    };
    // The "readable" listener must come first: it keeps "data" from switching
    // the stream to flowing mode, so "data" only reports reads by the guest.
    res.on("readable", stop);
    res.on("data", () => {
        if (res.readableLength === 0 && !res.complete) {
            start(betweenBytesMs);
        }
    });
    res.once("close", stop);
    start(firstByteMs);
}

/**
 * Close the connection of a response body dropped before its end, since nothing
 * will read the rest. Server requests share their socket with the response, so
 * they are left open.
 */
export function releaseHttpInputStream(message: IncomingMessage): void {
    const isResponse = typeof message.statusCode === "number";
    if (isResponse && !message.readableEnded) {
        message.destroy();
    }
}

const servers = new Map();

let responseCnt = 0;
const responses = new Map();

export async function stopHttpServer(id) {
    await new Promise((resolve) => servers.get(id).close(resolve));
}

export function clearOutgoingResponse(id) {
    responses.delete(id);
}

export async function getHttpServerAddress(id) {
    return servers.get(id).address();
}

export async function setOutgoingResponse(id, { statusCode, headers, streamId }) {
    const response = responses.get(id);
    const textDecoder = new TextDecoder();
    response.writeHead(
        statusCode,
        Object.fromEntries(headers.map(([key, val]) => [key, textDecoder.decode(val)])),
    );
    response.flushHeaders();
    const { stream } = getStreamOrThrow(streamId);
    stream.pipe(response);
    responses.delete(id);
}

export async function startHttpServer(id: number, { port, host }) {
    const server = getHttp().createServer((req, res) => {
        // MessagePort is only available when running in worker thread.
        if (!parentPort) {
            throw {
                tag: "internal-error",
                val: "Unable to post message. Likely running in main thread.",
            };
        }
        // create the streams and their ids
        const streamId = createReadableStream(req);
        const responseId = ++responseCnt;
        parentPort.postMessage({
            type: HTTP_SERVER_INCOMING_HANDLER,
            id,
            payload: {
                responseId,
                method: req.method,
                host: req.headers.host || host || "localhost",
                pathWithQuery: req.url,
                headers: Object.entries(req.headersDistinct).flatMap(([key, val]) =>
                    val?.map((val) => [key, val]),
                ),
                streamId,
            },
        });
        responses.set(responseId, res);
    });
    await new Promise((resolve, reject) => {
        // @ts-expect-error Resolve has different signature
        server.listen(port, host, resolve);
        server.on("error", reject);
    });
    servers.set(id, server);
}

export async function createHttpRequest(
    method,
    scheme,
    authority,
    pathWithQuery,
    headers,
    bodyId,
    connectTimeout,
    betweenBytesTimeout,
    firstByteTimeout,
) {
    let stream: NodeJS.ReadableStream | null = null;
    if (bodyId) {
        try {
            ({ stream } = getStreamOrThrow(bodyId));
        } catch (e: any) {
            if (e.tag === "closed") {
                throw {
                    tag: "internal-error",
                    val: "Unexpected closed body stream",
                };
            }
            // it should never be possible for the body stream to already
            // be closed, or for there to be a write error
            // we therefore just throw internal error here
            if (e.tag === "last-operation-failed") {
                throw {
                    tag: "internal-error",
                    val: e.val,
                };
            }
            // entirely unknown error -> trap
            throw e;
        }
    }
    try {
        // Make a request
        let req: ClientRequest;
        switch (scheme) {
            case "http:":
                req = getHttp().request({
                    agent: (httpAgent ??= new (getHttp().Agent)(agentOptions)),
                    method,
                    host: authority.split(":")[0],
                    port: authority.split(":")[1],
                    path: pathWithQuery,
                    timeout: connectTimeout && Number(connectTimeout / 1_000_000n),
                });
                break;
            case "https:":
                req = getHttps().request({
                    agent: (httpsAgent ??= new (getHttps().Agent)(agentOptions)),
                    method,
                    host: authority.split(":")[0],
                    port: authority.split(":")[1],
                    path: pathWithQuery,
                    timeout: connectTimeout && Number(connectTimeout / 1_000_000n),
                });
                break;
            default:
                throw { tag: "HTTP-protocol-error" };
        }
        for (const [key, value] of headers) {
            req.appendHeader(key, value);
        }
        req.flushHeaders();
        if (stream) {
            stream.pipe(req);
        } else {
            req.end();
        }
        const res: IncomingMessage = await new Promise((resolve, reject) => {
            req.once("timeout", () => {
                reject({
                    tag: "connection-timeout",
                });
                req.destroy();
            });
            req.once("response", resolve);
            req.once("close", () => reject);
            req.once("error", reject);
        });
        // The connect timeout set on the socket must not apply to the body.
        res.socket?.setTimeout(0);
        const betweenBytesMs = timerDelayMs(betweenBytesTimeout ?? DEFAULT_HTTP_TIMEOUT_NS);
        const firstByteMs = firstByteTimeout
            ? Math.min(timerDelayMs(firstByteTimeout), betweenBytesMs)
            : betweenBytesMs;
        enforceBodyTimeouts(res, firstByteMs, betweenBytesMs);
        const bodyStreamId = createReadableStream(res);
        return {
            status: res.statusCode,
            headers: Array.from(Object.entries(res.headers)),
            bodyStreamId,
        };
    } catch (e: any) {
        if (e?.tag) {
            throw e;
        }
        const err = getFirstError(e);
        switch (err.code) {
            case "ECONNRESET":
                throw { tag: "HTTP-protocol-error" };
            case "ENOTFOUND":
                throw {
                    tag: "DNS-error",
                    val: {
                        rcode: err.code,
                        infoCode: err.errno < 0 ? -err.errno : err.errno,
                    },
                };
            case "ECONNREFUSED":
                throw {
                    tag: "connection-refused",
                };
        }
        throw {
            tag: "internal-error",
            val: err.toString(),
        };
    }
}

function getFirstError(e) {
    if (typeof e !== "object" || e === null) {
        return e;
    }
    if (e.cause) {
        return getFirstError(e.cause);
    }
    if (e instanceof AggregateError) {
        return getFirstError(e.errors[0]);
    }
    return e;
}
