import { describe, expect, test } from 'vitest';

import { loadComponent, type StreamingBindings } from '../../src/streaming/index.js';
import { parse } from '../../src/wasm-tools.js';

const RUNTIME = new URL('../../../jco-cm-runtime/dist/', import.meta.url).href;

// Echoes a string back, after passing it to a host import
const GREETER = `(component
    (import "host" (instance $host (export "log" (func (param "message" string)))))
    (core module $memory (memory (export "memory") 1))
    (core instance $memory (instantiate $memory))
    (alias core export $memory "memory" (core memory $mem))
    (core func $log (canon lower (func $host "log") (memory $mem)))
    (core module $guest
        (import "host" "log" (func $log (param i32 i32)))
        (import "env" "memory" (memory 1))
        (global $next (mut i32) (i32.const 1024))
        (func (export "realloc") (param i32 i32 i32 i32) (result i32)
            (local $at i32)
            (local.set $at (global.get $next))
            (global.set $next (i32.add (global.get $next) (local.get 3)))
            (local.get $at))
        ;; logs its argument, then returns a pointer to (ptr, len) of it
        (func (export "echo") (param $ptr i32) (param $len i32) (result i32)
            (call $log (local.get $ptr) (local.get $len))
            (i32.store (i32.const 16) (local.get $ptr))
            (i32.store (i32.const 20) (local.get $len))
            (i32.const 16)))
    (core instance $guest (instantiate $guest
        (with "host" (instance (export "log" (func $log))))
        (with "env" (instance $memory))))
    (func (export "echo") (param "message" string) (result string)
        (canon lift (core func $guest "echo") (memory $mem) (realloc (core func $guest "realloc")))))`;

// Two nested components, one calling the other through an adapter
const COMPOSED = `(component
    (component $callee
        (core module $m (func (export "double") (param i32) (result i32)
            (i32.mul (local.get 0) (i32.const 2))))
        (core instance $i (instantiate $m))
        (func (export "double") (param "n" u32) (result u32) (canon lift (core func $i "double"))))
    (component $caller
        (import "double" (func $double (param "n" u32) (result u32)))
        (core func $double (canon lower (func $double)))
        (core module $m
            (import "callee" "double" (func $double (param i32) (result i32)))
            (func (export "quadruple") (param i32) (result i32)
                (call $double (call $double (local.get 0)))))
        (core instance $i (instantiate $m (with "callee" (instance (export "double" (func $double))))))
        (func (export "quadruple") (param "n" u32) (result u32) (canon lift (core func $i "quadruple"))))
    (instance $callee (instantiate $callee))
    (instance $caller (instantiate $caller (with "double" (func $callee "double"))))
    (export "quadruple" (func $caller "quadruple")))`;

describe('streaming: loadComponent', () => {
    test('loads from a response and instantiates repeatedly', async () => {
        const component = await loadComponent(new Response(await parse(GREETER)), { runtime: RUNTIME });
        expect(component.imports).toEqual(['host']);
        expect(component.exports).toEqual([['echo', 'function']]);
        expect(component.cached).toBe(false);

        const firstLog: string[] = [];
        const secondLog: string[] = [];
        const first = await component.instantiate({ host: { log: (message: string) => firstLog.push(message) } });
        const second = await component.instantiate({ host: { log: (message: string) => secondLog.push(message) } });
        expect(first.echo('world')).toBe('world');
        expect(second.echo('streaming ✓')).toBe('streaming ✓');
        expect(firstLog).toEqual(['world']);
        expect(secondLog).toEqual(['streaming ✓']);
    });

    test('runs a composition, reusing the modules compiled while streaming', async () => {
        const bytes = await parse(COMPOSED);
        let cached: StreamingBindings | undefined;
        const component = await loadComponent(bytes, {
            runtime: RUNTIME,
            cache: { get: () => undefined, set: (_key, bindings) => void (cached = bindings) },
        });
        const instance = await component.instantiate();
        expect(instance.quadruple(3)).toBe(12);

        // Both guest modules are referenced in place; anything else was generated
        const referenced = cached!.modules.filter((module) => 'offset' in module);
        expect(referenced).toHaveLength(2);
    });

    test('a cached component skips the bindgen', async () => {
        const bytes = await parse(GREETER);
        const entries = new Map<string, StreamingBindings>();
        const cache = {
            get: (key: string) => entries.get(key),
            set: (key: string, value: StreamingBindings) => void entries.set(key, value),
        };

        const first = await loadComponent(bytes, { runtime: RUNTIME, cache });
        expect(first.cached).toBe(false);
        expect(entries.size).toBe(1);

        const second = await loadComponent(bytes, { runtime: RUNTIME, cache });
        expect(second.cached).toBe(true);
        const instance = await second.instantiate({ host: { log: () => {} } });
        expect(instance.echo('again')).toBe('again');

        // Different options are a different entry
        await loadComponent(bytes, { runtime: RUNTIME, cache, bindings: { perfSyncFastPath: false } });
        expect(entries.size).toBe(2);
    });

    test('cache keys keep the name and runtime apart', async () => {
        const bytes = await parse(GREETER);
        const keys: string[] = [];
        // Stop each load at the cache lookup, once its key is known
        const cache = {
            get: (key: string) => {
                keys.push(key);
                throw new Error('looked up');
            },
            set: () => {},
        };
        const runtime = new URL(RUNTIME);
        const load = (name: string, base: string) => loadComponent(bytes, { name, runtime: base, cache });
        await expect(load('x', runtime.href)).rejects.toThrow('looked up');
        await expect(
            load(`x:${runtime.protocol.slice(0, -1)}`, runtime.href.slice(runtime.protocol.length)),
        ).rejects.toThrow('looked up');
        expect(keys).toHaveLength(2);
        expect(keys[0]).not.toBe(keys[1]);
    });

    test.each([false, true])('aborting cancels a stalled download (useBindingPlan: %s)', async (useBindingPlan) => {
        const bytes = await parse(GREETER);
        const reason = new Error('aborted');
        const controller = new AbortController();
        let cancelled: unknown;
        const stalled = new ReadableStream<Uint8Array>({
            start(source) {
                source.enqueue(bytes.slice(0, 20));
            },
            cancel(error) {
                cancelled = error;
            },
        });
        const loading = loadComponent(stalled, { runtime: RUNTIME, useBindingPlan, signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.abort(reason);
        await expect(loading).rejects.toBe(reason);
        expect(cancelled).toBe(reason);
    });
});
