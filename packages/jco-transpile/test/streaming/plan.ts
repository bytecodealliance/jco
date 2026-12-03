import { describe, expect, test } from 'vitest';

import {
    generateBindingPlan,
    loadComponent,
    streamComponent,
    type StreamingComponent,
} from '../../src/streaming/index.js';
import { jsName } from '../../src/streaming/plan.js';
import { parse } from '../../src/wasm-tools.js';

const RUNTIME = new URL('../../../jco-cm-runtime/dist/', import.meta.url).href;

// Two linked core modules, a start function and a trapping export: within plan version 1
const COUNTER = `(component
    (core module $state
        (global $count (mut i32) (i32.const 0))
        (func (export "increment") (result i32)
            (global.set $count (i32.add (global.get $count) (i32.const 1)))
            (global.get $count)))
    (core instance $state (instantiate $state))
    (core module $client
        (import "state" "increment" (func $increment (result i32)))
        (func $start (drop (call $increment)))
        (start $start)
        (func (export "read") (result i32) (call $increment))
        (func (export "fail") (result i32) unreachable))
    (core instance $client (instantiate $client (with "state" (instance $state))))
    (func (export "next-value") (result s32) (canon lift (core func $client "read")))
    (func (export "fail") (result s32) (canon lift (core func $client "fail"))))`;

// A host import puts this outside plan version 1
const WITH_IMPORT = `(component
    (import "host" (func $host (result s32)))
    (core func $lower (canon lower (func $host)))
    (core module $m
        (import "" "host" (func $host (result i32)))
        (func (export "run") (result i32) (i32.add (call $host) (i32.const 1))))
    (core instance $i (instantiate $m (with "" (instance (export "host" (func $lower))))))
    (func (export "run") (result s32) (canon lift (core func $i "run"))))`;

/** Yield `bytes` in chunks of `size` bytes, each on a later tick. */
async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
    for (let offset = 0; offset < bytes.length; offset += size) {
        await Promise.resolve();
        yield bytes.slice(offset, offset + size);
    }
}

/** A cache that fails the test if bindings are generated or looked up. */
const untouchedCache = {
    get: () => expect.unreachable('a binding plan does not look up bindings'),
    set: () => expect.unreachable('a binding plan does not generate bindings'),
};

/** Exercise the counter as generated bindings would behave. */
async function checkCounter(component: StreamingComponent) {
    const [first, second] = await Promise.all([component.instantiate(), component.instantiate()]);
    const firstNext = first.nextValue as () => number;
    const secondNext = second.nextValue as () => number;
    // The start function has already counted once
    expect(firstNext()).toBe(2);
    expect(firstNext()).toBe(3);
    expect(secondNext()).toBe(2);
    // A trap ends that instance only
    expect(first.fail as () => number).toThrow(WebAssembly.RuntimeError);
    expect(firstNext).toThrow(WebAssembly.RuntimeError);
    expect(secondNext()).toBe(3);
}

describe('streaming: binding plans', () => {
    test('a component within plan version 1 runs from its plan, as with generated bindings', async () => {
        const bytes = await parse(COUNTER);

        const planned = await loadComponent(new Response(bytes), {
            runtime: RUNTIME,
            useBindingPlan: true,
            cache: untouchedCache,
        });
        expect(planned.usesBindingPlan).toBe(true);
        expect(planned.imports).toEqual([]);
        expect(planned.exports).toEqual([
            ['next-value', 'function'],
            ['fail', 'function'],
        ]);
        await checkCounter(planned);

        const generated = await loadComponent(bytes, { runtime: RUNTIME });
        expect(generated.usesBindingPlan).toBe(false);
        await checkCounter(generated);
    });

    test('a component streamed in chunks of any size runs from its plan', async () => {
        const bytes = await parse(COUNTER);
        for (const size of [1, 7]) {
            const component = await loadComponent(chunked(bytes, size), {
                runtime: RUNTIME,
                useBindingPlan: true,
                cache: untouchedCache,
            });
            expect(component.usesBindingPlan).toBe(true);
            expect(((await component.instantiate()).nextValue as () => number)()).toBe(2);
        }
    });

    test('a component outside plan version 1 gets generated bindings', async () => {
        const component = await loadComponent(await parse(WITH_IMPORT), { runtime: RUNTIME, useBindingPlan: true });
        expect(component.usesBindingPlan).toBe(false);
        const instance = await component.instantiate({ host: { default: () => 41 } });
        expect((instance.run as () => number)()).toBe(42);
    });

    test('a truncated component is rejected', async () => {
        const bytes = await parse(COUNTER);
        await expect(
            loadComponent(chunked(bytes.subarray(0, bytes.length - 3), 16), { runtime: RUNTIME, useBindingPlan: true }),
        ).rejects.toThrow(/ends unexpectedly/);
    });

    test.each([false, true])('a component exporting then is rejected (binding plan: %s)', async (useBindingPlan) => {
        const bytes = await parse(
            lifting('(func (export "f") (result i32) i32.const 0)').replace(
                '(export "f") (result s32)',
                '(export "then") (result s32)',
            ),
        );
        await expect(loadComponent(bytes, { runtime: RUNTIME, useBindingPlan })).rejects.toThrow(
            /export `then`.* async instantiation/,
        );
    });

    test('export names follow generated bindings', () => {
        expect(jsName('next')).toBe('next');
        expect(jsName('next-value')).toBe('nextValue');
        expect(jsName('get-HTTP-status')).toBe('getHttpStatus');
        expect(jsName('v2-api')).toBe('v2Api');
    });
});

const EXAMPLE = new URL('../../../../examples/components/binding-plan/', import.meta.url);

const PLANNED = {
    // A synthetic core instance renames an export between modules
    synthetic: {
        wat: `(component
            (core module $provider (func (export "value") (result i32) i32.const 42))
            (core instance $instance (instantiate $provider))
            (alias core export $instance "value" (core func $value))
            (core instance $namespace (export "renamed" (func $value)))
            (core module $consumer (import "host" "renamed" (func (result i32))))
            (core instance (instantiate $consumer (with "host" (instance $namespace))))
            (type $read (func (result s32)))
            (func (export "read") (type $read) (canon lift (core func $value)))
            (export "again" (func 0)))`,
        plan: {
            version: 1,
            modules: ['module-0.wasm', 'module-1.wasm'],
            instances: [
                { module: 0, args: [] },
                { module: 1, args: [{ instance: 0, name: 'value' }] },
            ],
            liftS32: [
                // In the order of the export section: inline exports follow explicit ones
                { name: 'again', source: { instance: 0, name: 'value' } },
                { name: 'read', source: { instance: 0, name: 'value' } },
            ],
        },
    },
    // Memories, tables and globals are linked between modules too
    shared: {
        wat: `(component
            (core module $a (memory (export "m") 1 2) (table (export "t") 1 funcref) (global (export "g") i32 (i32.const 7))
                (func (export "f") (result i32) i32.const 1))
            (core instance $a (instantiate $a))
            (core module $b (import "a" "m" (memory 1)) (import "a" "t" (table 1 funcref)) (import "a" "g" (global i32))
                (func (export "get") (result i32) global.get 0))
            (core instance $b (instantiate $b (with "a" (instance $a))))
            (func (export "get") (result s32) (canon lift (core func $b "get"))))`,
        plan: {
            version: 1,
            modules: ['module-0.wasm', 'module-1.wasm'],
            instances: [
                { module: 0, args: [] },
                {
                    module: 1,
                    args: [
                        { instance: 0, name: 'm' },
                        { instance: 0, name: 't' },
                        { instance: 0, name: 'g' },
                    ],
                },
            ],
            liftS32: [{ name: 'get', source: { instance: 1, name: 'get' } }],
        },
    },
};

/** A component lifting the core function `f`, defined by `func`, as `func() -> s32`. */
const lifting = (func: string, options = '') => `(component
    (core module $m ${func})
    (core instance $i (instantiate $m))
    (func (export "f") (result s32) (canon lift (core func $i "f") ${options})))`;

const UNPLANNED = {
    import: WITH_IMPORT,
    nested: `(component (component (core module)))`,
    string: `(component
        (core module $m (memory (export "memory") 1)
            (func (export "f") (result i32) i32.const 0)
            (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (alias core export $i "memory" (core memory $memory))
        (func (export "f") (result string) (canon lift (core func $i "f") (memory $memory))))`,
    params: `(component
        (core module $m (func (export "f") (param i32) (result i32) local.get 0))
        (core instance $i (instantiate $m))
        (func (export "f") (param "x" s32) (result s32) (canon lift (core func $i "f"))))`,
    unsigned: `(component
        (core module $m (func (export "f") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (func (export "f") (result u32) (canon lift (core func $i "f"))))`,
    'core result': lifting('(func (export "f") (result i64) i64.const 0)'),
    'string encodings': lifting(
        '(func (export "f") (result i32) i32.const 0)',
        'string-encoding=utf8 string-encoding=utf16',
    ),
    'core import type': `(component
        (core module $a (func (export "f") (result i32) i32.const 0))
        (core instance $a (instantiate $a))
        (core module $b (import "a" "f" (func (param i32))) (func (export "g") (result i32) i32.const 0))
        (core instance $b (instantiate $b (with "a" (instance $a))))
        (func (export "g") (result s32) (canon lift (core func $b "g"))))`,
    // Invalid components, which a validator rejects, have no plan either
    'duplicate instantiation argument': `(component
        (core module $a (func (export "f") (result i32) i32.const 1))
        (core instance $a1 (instantiate $a))
        (core instance $a2 (instantiate $a))
        (core module $b (import "x" "f" (func (result i32))) (func (export "g") (result i32) call 0))
        (core instance $b (instantiate $b (with "x" (instance $a1)) (with "x" (instance $a2))))
        (func (export "g") (result s32) (canon lift (core func $b "g"))))`,
    // Aliases are checked even when nothing uses them
    'alias of a missing export': `(component
        (core module $m (func (export "f") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (alias core export $i "missing" (core func))
        (func (export "f") (result s32) (canon lift (core func $i "f"))))`,
    'alias of another kind': `(component
        (core module $m (memory (export "m") 1) (func (export "f") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (alias core export $i "m" (core func))
        (func (export "f") (result s32) (canon lift (core func $i "f"))))`,
    'export name that is not a WIT name': lifting('(func (export "f") (result i32) i32.const 0)').replace(
        '(export "f") (result s32)',
        '(export "__proto__") (result s32)',
    ),
    // An exports object with a then member is a thenable
    'export named then': lifting('(func (export "f") (result i32) i32.const 0)').replace(
        '(export "f") (result s32)',
        '(export "THEN") (result s32)',
    ),
    'export names equal ignoring case': `(component
        (core module $m (func (export "f") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (func $f (result s32) (canon lift (core func $i "f")))
        (export "foo-bar" (func $f))
        (export "foo-BAR" (func $f)))`,
    // Only function and primitive types are read
    'record type': `(component
        (type (record (field "a" s32)))
        (core module $m (func (export "f") (result i32) i32.const 0))
        (core instance $i (instantiate $m))
        (func (export "f") (result s32) (canon lift (core func $i "f"))))`,
};

describe('streaming: plan decoder', () => {
    test('builds the plan the ahead-of-time producer builds', async () => {
        const { readFile } = await import('node:fs/promises');
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const bytes = await parse(await readFile(new URL('counter.wat', EXAMPLE), 'utf8'));
        const reference = JSON.parse(await readFile(new URL('counter.plan.json', EXAMPLE), 'utf8'));
        expect(decodePlan(bytes)).toEqual(reference);
    });

    test.each(Object.keys(PLANNED))('builds the plan of a component within plan version 1 (%s)', async (name) => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const { wat, plan } = PLANNED[name as keyof typeof PLANNED];
        expect(decodePlan(await parse(wat))).toEqual(plan);
    });

    test.each(Object.keys(UNPLANNED))('has no plan for a component outside plan version 1 (%s)', async (name) => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        expect(decodePlan(await parse(UNPLANNED[name as keyof typeof UNPLANNED]))).toBeUndefined();
    });

    test('accepts export names of several words, in either case', async () => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const bytes = await parse(
            lifting('(func (export "f") (result i32) i32.const 0)').replace(
                '(export "f") (result s32)',
                '(export "get-HTTP-status2") (result s32)',
            ),
        );
        expect(decodePlan(bytes)?.liftS32.map(({ name }) => name)).toEqual(['get-HTTP-status2']);
    });

    test('has no plan for duplicate exports or trailing bytes', async () => {
        const { decodePlan } = await import('../../src/streaming/plan-decoder.js');
        const bytes = await parse(COUNTER);
        // The export section is last: export "fail" again
        const duplicate = await parse(COUNTER.replace(/\)$/, ' (export "fail" (func 1)))'));
        expect(decodePlan(duplicate)).toBeUndefined();
        // Grow the last section by one byte, without changing what it holds
        const last = bytes.lastIndexOf(11, bytes.length - 2);
        const padded = new Uint8Array([
            ...bytes.subarray(0, last + 1),
            bytes[last + 1]! + 1,
            ...bytes.subarray(last + 2),
            0,
        ]);
        expect(decodePlan(bytes)).toBeDefined();
        expect(decodePlan(padded)).toBeUndefined();
    });
});

describe('streaming: generating binding plans ahead of time', () => {
    test('a component within plan version 1 gives its plan and the bytes of its core modules', async () => {
        const { readFile } = await import('node:fs/promises');
        const bytes = await parse(await readFile(new URL('counter.wat', EXAMPLE), 'utf8'));
        const generated = await generateBindingPlan(bytes);
        expect(generated?.plan).toEqual(JSON.parse(await readFile(new URL('counter.plan.json', EXAMPLE), 'utf8')));

        // Each module is the exact range of the component that a streaming load compiles
        const stream = streamComponent(bytes);
        await stream.bytes;
        expect(generated?.modules).toEqual(
            stream.modules.map(({ offset, length }) => bytes.slice(offset, offset + length)),
        );
        for (const module of generated!.modules) {
            expect(WebAssembly.validate(module)).toBe(true);
        }
    });

    test('a component outside plan version 1 has none', async () => {
        expect(await generateBindingPlan(await parse(WITH_IMPORT))).toBeUndefined();
    });
});
