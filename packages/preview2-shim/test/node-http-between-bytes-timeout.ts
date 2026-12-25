import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { http } from "@bytecodealliance/preview2-shim";
import { afterEach, assert, suite, test } from "vitest";

import type { InputStream } from "../types/interfaces/wasi-io-streams.js";

const { outgoingHandler, types } = http;
const NANOSECONDS_PER_MILLISECOND = 1_000_000n;
const DEADLINE_MS = 5_000;
const symbolDispose: typeof Symbol.dispose = Symbol.dispose || Symbol.for("dispose");

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits without blocking the thread, which also runs the HTTP server. */
async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + DEADLINE_MS;
    while (!condition()) {
        assert.isBelow(Date.now(), deadline, `timed out waiting for ${what}`);
        await sleep(5);
    }
}

let server: Server | undefined;

interface Timeouts {
    connectMs?: number | null;
    betweenBytesMs: number;
}

/** Requests a body written by `respond` once the response headers are sent. */
async function openBody(
    respond: (response: ServerResponse) => void,
    { connectMs, betweenBytesMs }: Timeouts,
): Promise<{ stream: InputStream; closed: () => boolean }> {
    let closed = false;
    server = createServer((_request, response) => {
        response.on("close", () => (closed = true));
        response.flushHeaders();
        respond(response);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));

    const request = new types.OutgoingRequest(new types.Fields());
    request.setScheme({ tag: "HTTP" });
    request.setAuthority(`127.0.0.1:${(server.address() as AddressInfo).port}`);
    request.setPathWithQuery("/");
    types.OutgoingBody.finish(request.body(), undefined);

    const options = new types.RequestOptions();
    options.setBetweenBytesTimeout(BigInt(betweenBytesMs) * NANOSECONDS_PER_MILLISECOND);
    if (connectMs !== undefined) {
        options.setConnectTimeout(
            connectMs === null ? undefined : BigInt(connectMs) * NANOSECONDS_PER_MILLISECOND,
        );
    }

    const future = outgoingHandler.handle(request, options);
    const pollable = future.subscribe();
    await until(() => pollable.ready(), "the response");
    const result = future.get();
    assert(result?.tag === "ok" && result.val.tag === "ok");
    return { stream: result.val.val.consume().stream(), closed: () => closed };
}

/** Reads until the stream fails or closes. */
async function drain(stream: InputStream): Promise<{ bytes: number; error: any }> {
    const pollable = stream.subscribe();
    const deadline = Date.now() + DEADLINE_MS;
    let bytes = 0;
    while (true) {
        assert.isBelow(Date.now(), deadline, "timed out waiting for the body to end");
        await until(() => pollable.ready(), "the body");
        // An idle body can report ready, so always let the server run.
        await sleep(1);
        try {
            bytes += stream.read(65_536n).byteLength;
        } catch (error) {
            return { bytes, error };
        }
    }
}

function assertTimedOut(error: any): void {
    assert.strictEqual(error.tag, "last-operation-failed");
    assert.include(error.val.toDebugString(), "between-bytes-timeout");
}

afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
});

suite("Node.js HTTP between-bytes-timeout", () => {
    test("a body that stalls after the headers fails and closes the connection", async () => {
        const { stream, closed } = await openBody(() => {}, { betweenBytesMs: 100 });
        const { bytes, error } = await drain(stream);
        assert.strictEqual(bytes, 0);
        assertTimedOut(error);
        await until(closed, "the connection to close");
    });

    test("a body that stalls after a chunk fails without a connect timeout", async () => {
        const { stream } = await openBody((response) => response.write("abcd"), {
            betweenBytesMs: 200,
            connectMs: null,
        });
        const { bytes, error } = await drain(stream);
        assert.strictEqual(bytes, 4);
        assertTimedOut(error);
    });

    test("a timeout of zero fails a stalled body immediately", async () => {
        const { stream } = await openBody(() => {}, { betweenBytesMs: 0 });
        assertTimedOut((await drain(stream)).error);
    });

    test("the timer restarts for every chunk, and the connect timeout does not apply", async () => {
        const { stream } = await openBody(
            async (response) => {
                for (let i = 0; i < 5; i++) {
                    await sleep(150);
                    response.write("x");
                }
                response.end();
            },
            { betweenBytesMs: 500, connectMs: 100 },
        );
        const { bytes, error } = await drain(stream);
        assert.strictEqual(bytes, 5);
        assert.strictEqual(error.tag, "closed");
    });

    test("a guest that is slow to read a body does not time out", async () => {
        const size = 3_000_000;
        const { stream } = await openBody((response) => response.end(Buffer.alloc(size)), {
            betweenBytesMs: 200,
        });
        let first = 0;
        await until(() => (first = stream.read(1n).byteLength) > 0, "the body");
        await sleep(600);
        const { bytes, error } = await drain(stream);
        assert.strictEqual(first + bytes, size);
        assert.strictEqual(error.tag, "closed");
    });

    test("dropping an unfinished body closes the connection", async () => {
        const { stream, closed } = await openBody((response) => response.write("abcd"), {
            betweenBytesMs: 60_000,
        });
        (stream as InputStream & Disposable)[symbolDispose]();
        await until(closed, "the connection to close");
    });
});
