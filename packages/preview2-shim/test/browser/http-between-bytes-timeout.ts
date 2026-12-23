import assert from "node:assert/strict";
import { afterEach, suite, test, vi } from "vitest";
import { outgoingHandler, types } from "../../src/browser/http.js";
import type { InputStream } from "../../types/interfaces/wasi-io-streams.js";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const NANOSECONDS_PER_MILLISECOND = 1_000_000n;

const resources = new Set<object>();

function own<T extends object>(resource: T): T {
    resources.add(resource);
    return resource;
}

function dispose(resource: object): void {
    resources.delete(resource);
    const method: unknown = Reflect.get(resource, Symbol.dispose || Symbol.for("dispose"));
    assert.ok(typeof method === "function");
    method.call(resource);
}

/** Opens the response body stream, optionally with a between-bytes timeout in milliseconds. */
async function openBody(response: Response, betweenBytesTimeoutMs?: number): Promise<InputStream> {
    vi.stubGlobal("fetch", async (): Promise<Response> => response);

    const request = own(new types.OutgoingRequest(new types.Fields()));
    request.setMethod({ tag: "get" });
    request.setScheme({ tag: "HTTPS" });
    request.setAuthority("example.com");
    request.setPathWithQuery("/");

    let options: InstanceType<typeof types.RequestOptions> | undefined;
    if (betweenBytesTimeoutMs !== undefined) {
        options = new types.RequestOptions();
        options.setBetweenBytesTimeout(BigInt(betweenBytesTimeoutMs) * NANOSECONDS_PER_MILLISECOND);
    }

    const future = own(outgoingHandler.handle(request, options));
    const pollable = own(future.subscribe());
    await pollable.block();
    dispose(pollable);

    const result = future.get();
    assert.ok(result?.tag === "ok" && result.val.tag === "ok");
    const body = own(own(result.val.val).consume());
    return own(body.stream());
}

/** Creates a response body that only produces data when the test enqueues it. */
function controlledResponse(onCancel: () => void): {
    response: Response;
    controller: ReadableStreamDefaultController<Uint8Array>;
} {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const source = new ReadableStream<Uint8Array>(
        {
            start: (value) => {
                controller = value;
            },
            cancel: onCancel,
        },
        { highWaterMark: 0 },
    );
    return { response: new Response(source), controller };
}

afterEach(() => {
    try {
        for (const resource of [...resources].reverse()) {
            dispose(resource);
        }
    } finally {
        vi.unstubAllGlobals();
    }
});

suite("Browser HTTP between-bytes-timeout", () => {
    test("a body that stalls after headers fails with a timeout error", async () => {
        const { response } = controlledResponse(() => {});
        const stream = await openBody(response, 50);
        const pollable = own(stream.subscribe());

        assert.deepStrictEqual(stream.read(4n), new Uint8Array(0));
        await pollable.block();

        assert.throws(
            () => stream.read(4n),
            (thrown: unknown) => {
                assert.ok(typeof thrown === "object" && thrown !== null);
                assert.strictEqual(Reflect.get(thrown, "tag"), "last-operation-failed");
                return true;
            },
        );
        assert.throws(() => stream.read(4n), { tag: "closed" });
    });

    test("a timeout cancels the underlying stream", async () => {
        const cancel = vi.fn();
        const { response } = controlledResponse(cancel);
        const stream = await openBody(response, 50);
        const pollable = own(stream.subscribe());

        stream.read(1n);
        await pollable.block();
        await sleep(0);

        assert.strictEqual(cancel.mock.calls.length, 1);
        const [reason] = cancel.mock.calls[0];
        assert.ok(reason instanceof Error);
        assert.strictEqual(reason.message, "between-bytes-timeout");
    });

    test("data that arrives before the timeout is delivered", async () => {
        const cancel = vi.fn();
        const { response, controller } = controlledResponse(cancel);
        const stream = await openBody(response, 200);
        const pollable = own(stream.subscribe());

        stream.read(1n);
        controller.enqueue(encode("abcd"));
        await pollable.block();

        assert.deepStrictEqual(stream.read(10n), encode("abcd"));
        assert.strictEqual(cancel.mock.calls.length, 0);
    });

    test("the timer restarts for every chunk", async () => {
        const cancel = vi.fn();
        const { response, controller } = controlledResponse(cancel);
        const stream = await openBody(response, 150);
        const pollable = own(stream.subscribe());
        const received: string[] = [];

        stream.read(1n);
        for (const chunk of ["one", "two", "three"]) {
            await sleep(100);
            controller.enqueue(encode(chunk));
            await pollable.block();
            received.push(new TextDecoder().decode(stream.read(10n)));
        }

        assert.deepStrictEqual(received, ["one", "two", "three"]);
        assert.strictEqual(cancel.mock.calls.length, 0);
    });

    test("without a timeout from the guest, the default timeout applies", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const cancel = vi.fn();
            const { response } = controlledResponse(cancel);
            const stream = await openBody(response);
            const pollable = own(stream.subscribe());

            stream.read(1n);
            await vi.advanceTimersByTimeAsync(599_000);
            assert.strictEqual(pollable.ready(), false);
            assert.strictEqual(cancel.mock.calls.length, 0);

            await vi.advanceTimersByTimeAsync(2_000);
            assert.strictEqual(pollable.ready(), true);
            assert.throws(() => stream.read(1n), { tag: "last-operation-failed" });
            assert.strictEqual(cancel.mock.calls.length, 1);
        } finally {
            vi.useRealTimers();
        }
    });

    test("a timeout of zero fails the stalled body immediately", async () => {
        const cancel = vi.fn();
        const { response } = controlledResponse(cancel);
        const stream = await openBody(response, 0);
        const pollable = own(stream.subscribe());

        stream.read(1n);
        await pollable.block();

        assert.throws(() => stream.read(1n), { tag: "last-operation-failed" });
        assert.strictEqual(cancel.mock.calls.length, 1);
    });
});
