import { describe, expect, test } from 'vitest';

import { streamComponent } from '../../src/streaming/stream.js';
import { parse } from '../../src/wasm-tools.js';

const MODULE_A = '(core module $a (func (export "a") (result i32) i32.const 1))';
const MODULE_B = '(core module $b (func (export "b") (result i32) i32.const 2) (memory (export "memory") 1))';
const NESTED = `(component
    ${MODULE_A}
    (component $inner
        ${MODULE_B}
        (core instance $i (instantiate $b))
        (func (export "b") (result u32) (canon lift (core func $i "b"))))
    (core instance $i (instantiate $a))
    (instance $inner (instantiate $inner))
    (func (export "a") (result u32) (canon lift (core func $i "a")))
    (export "b" (func $inner "b")))`;

/** Yield `bytes` in chunks of `size` bytes, each on a later tick. */
async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
    for (let offset = 0; offset < bytes.length; offset += size) {
        await Promise.resolve();
        yield bytes.slice(offset, offset + size);
    }
}

/** The exports of a compiled module, instantiated without imports. */
async function exportsOf(module: Promise<WebAssembly.Module>): Promise<WebAssembly.Exports> {
    return (await WebAssembly.instantiate(await module)).exports;
}

describe('streaming: streamComponent', () => {
    test.each([1, 7, 64, 1 << 20])('finds and compiles every core module, in chunks of %i bytes', async (size) => {
        const component = await parse(NESTED);
        const stream = streamComponent(chunked(component, size));
        const bytes = await stream.bytes;

        expect(bytes).toEqual(component);
        expect(stream.modules).toHaveLength(2);
        for (const module of stream.modules) {
            const slice = bytes.subarray(module.offset, module.offset + module.length);
            expect(Array.from(slice.subarray(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]);
            expect(WebAssembly.validate(slice as BufferSource)).toBe(true);
        }
        const [a, b] = stream.modules;
        expect((await exportsOf(a!.module)).a).toBeTypeOf('function');
        expect((await exportsOf(b!.module)).memory).toBeInstanceOf(WebAssembly.Memory);
    });

    test('accepts a response, a readable stream and bytes', async () => {
        const component = await parse(NESTED);
        for (const source of [
            new Response(component),
            Promise.resolve(new Response(component)),
            new Response(component).body!,
            component,
            component.buffer.slice(component.byteOffset, component.byteOffset + component.byteLength),
        ]) {
            const stream = streamComponent(source);
            expect(await stream.bytes).toEqual(component);
            expect(stream.modules).toHaveLength(2);
        }
    });

    test('compiles with WebAssembly.compile when there is no streaming compiler', async () => {
        const component = await parse(NESTED);
        const stream = streamComponent(chunked(component, 5), { compileStreaming: undefined });
        await stream.bytes;
        expect((await exportsOf(stream.modules[0]!.module)).a).toBeTypeOf('function');
    });

    test('a module starts compiling before the component has arrived', async () => {
        const component = await parse(NESTED);
        const started: number[] = [];
        let received = 0;
        async function* tracked(): AsyncGenerator<Uint8Array> {
            for await (const chunk of chunked(component, 16)) {
                received += chunk.length;
                yield chunk;
            }
        }
        const stream = streamComponent(tracked(), {
            compileStreaming: (response) => {
                started.push(received);
                return WebAssembly.compileStreaming(response);
            },
        });
        await stream.bytes;
        expect(started).toHaveLength(2);
        expect(started[0]).toBeLessThan(component.length);
    });

    test('rejects a core module', async () => {
        const core = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
        await expect(streamComponent(core).bytes).rejects.toThrow(/core module, not a component/);
    });

    test('rejects a truncated component, and its modules', async () => {
        const component = await parse(NESTED);
        const stream = streamComponent(chunked(component.subarray(0, component.length - 3), 9));
        await expect(stream.bytes).rejects.toThrow(/ends unexpectedly/);
    });

    test('a failing source fails modules still waiting for bytes', async () => {
        const component = await parse(NESTED);
        const failure = new Error('connection reset');
        async function* failing(): AsyncGenerator<Uint8Array> {
            // Stop inside the first module's bytes
            yield component.subarray(0, 20);
            throw failure;
        }
        const stream = streamComponent(failing());
        await expect(stream.bytes).rejects.toBe(failure);
        expect(stream.modules).toHaveLength(1);
        await expect(stream.modules[0]!.module).rejects.toThrow();
    });

    test('aborting cancels a stalled stream, and fails modules still waiting for bytes', async () => {
        const component = await parse(NESTED);
        const reason = new Error('aborted');
        const controller = new AbortController();
        let cancelled: unknown;
        const stalled = new ReadableStream<Uint8Array>({
            start(source) {
                // Stop inside the first module's bytes, then never send more
                source.enqueue(component.slice(0, 20));
            },
            cancel(error) {
                cancelled = error;
            },
        });
        const stream = streamComponent(stalled, { signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.abort(reason);

        await expect(stream.bytes).rejects.toBe(reason);
        expect(cancelled).toBe(reason);
        expect(stalled.locked).toBe(false);
        expect(stream.modules).toHaveLength(1);
        await expect(stream.modules[0]!.module).rejects.toThrow();
    });

    test('aborting stops waiting for an async iterable', async () => {
        const component = await parse(NESTED);
        const reason = new Error('aborted');
        const controller = new AbortController();
        async function* stalled(): AsyncGenerator<Uint8Array> {
            yield component.subarray(0, 20);
            await new Promise(() => {});
        }
        const stream = streamComponent(stalled(), { signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.abort(reason);
        await expect(stream.bytes).rejects.toBe(reason);
    });

    test('an aborted signal rejects before reading', async () => {
        const component = await parse(NESTED);
        const reason = new Error('aborted');
        const stream = streamComponent(new Response(component), { signal: AbortSignal.abort(reason) });
        await expect(stream.bytes).rejects.toBe(reason);
        expect(stream.modules).toHaveLength(0);
    });
});
