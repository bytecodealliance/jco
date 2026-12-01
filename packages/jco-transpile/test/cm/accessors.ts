import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { WASIShim } from '@bytecodealliance/preview2-shim/instantiation';
import { assert, test } from 'vitest';

import { LOCAL_TEST_COMPONENTS_DIR } from '../common.js';
import { loadTranspiledComponent, setupAsyncTest, typeCheckGenerated } from '../helpers.js';
import { transpileBytes } from '../transpilation.js';

test('WIT accessors forward reads, writes, receivers, and declared errors', async () => {
    class Counter {
        static maxCount = 20;
        #count: number;

        constructor(initial: number) {
            this.#count = initial;
        }

        get count() {
            return this.#count;
        }

        set count(value: number) {
            this.#count = value;
        }
    }

    let worldValue = 2;
    let reads = 0;
    const host = {
        Counter,
        stored: 1,
        get value() {
            reads++;
            if (this.stored === 42) {
                throw 'bad read';
            }
            return this.stored;
        },
        set value(value: number) {
            if (value === 99) {
                throw 'bad write';
            }
            this.stored = value;
        },
        get readOnly() {
            return 'read only';
        },
    };
    const { cleanup, instance } = await setupAsyncTest({
        component: {
            path: join(LOCAL_TEST_COMPONENTS_DIR, 'wit-accessors.wasm'),
            imports: {
                ...new WASIShim().getImportObject(),
                gauge: {
                    default: class {
                        reading = 0;
                    },
                },
                'test:accessors/properties': host,
                '[get]host-value': { default: () => worldValue },
                '[set]host-value': {
                    default: (value: number) => {
                        worldValue = value;
                    },
                },
            },
        },
    });

    try {
        const api = instance.properties;
        assert.strictEqual(instance['test:accessors/properties'], api);
        assert.equal(reads, 0);
        assert.equal(api.value, 1);
        assert.equal(reads, 1);
        api.value = 3;
        assert.equal(host.stored, 3);
        assert.equal(api.readOnly, 'read only');
        assert.isUndefined(Object.getOwnPropertyDescriptor(api, 'readOnly')?.set);

        assert.throws(() => {
            api.value = 99;
        }, /bad write/);
        assert.equal(host.stored, 3);
        api.value = 42;
        assert.throws(() => api.value, /bad read/);

        const first = new api.Counter(6);
        const second = new api.Counter(7);
        first.count = 8;
        assert.equal(first.count, 8);
        assert.equal(second.count, 7);
        assert.equal(api.Counter.maxCount, 20);
        api.Counter.maxCount = 33;
        assert.equal(Counter.maxCount, 33);

        assert.equal(instance.sample(123), 123);
        assert.equal(instance.$getGuestValue(), 2);
        instance.$setGuestValue(5);
        assert.equal(worldValue, 5);
    } finally {
        await cleanup();
    }
});

test('ES module declarations expose typed accessor properties', async () => {
    const bytes = await readFile(join(LOCAL_TEST_COMPONENTS_DIR, 'wit-accessors.wasm'));
    const { files } = await transpileBytes(bytes, { name: 'accessors' });
    assert.deepEqual(await typeCheckGenerated(files, ['wit-accessors.mts']), []);
});

test.each(['', '#settings'])('ES module mapping "%s" keeps live properties and resource imports', async (member) => {
    const bytes = await readFile(join(LOCAL_TEST_COMPONENTS_DIR, 'wit-accessors.wasm'));
    const host = new URL('../fixtures/wit-accessor-host.mjs', import.meta.url).href;
    const { instance, cleanup } = await loadTranspiledComponent(bytes, {
        map: {
            'test:accessors/properties': host + member,
            gauge: host + '#Gauge',
            '[get]host-value': host + '#getValue',
            '[set]host-value': host + '#setValue',
        },
    });
    try {
        instance.properties.value = 12;
        assert.equal(instance.$getGuestValue(), 12);
        instance.$setGuestValue(34);
        assert.equal(instance.properties.value, 34);
        assert.equal(new instance.properties.Counter(56).count, 56);
        assert.equal(instance.sample(78), 78);
    } finally {
        await cleanup();
    }
});

test('settable properties require a default-exported object from an unmapped module', async () => {
    const bytes = await readFile(join(LOCAL_TEST_COMPONENTS_DIR, 'wit-accessors.wasm'));
    const host = new URL('../fixtures/wit-accessor-named-host.mjs', import.meta.url).href;
    const error = await loadTranspiledComponent(bytes, {
        map: {
            'test:accessors/properties': host,
            gauge: host + '#Gauge',
            '[get]host-value': host + '#getValue',
            '[set]host-value': host + '#setValue',
        },
    }).then(
        ({ cleanup }) => cleanup(),
        (error: unknown) => error,
    );
    assert.instanceOf(error, TypeError);
    assert.match((error as TypeError).message, /must default-export an object with the settable properties: value$/);
});

test('instantiation reports a missing property interface', async () => {
    const bytes = await readFile(join(LOCAL_TEST_COMPONENTS_DIR, 'wit-accessors.wasm'));
    const error = await loadTranspiledComponent(
        bytes,
        { instantiation: 'async' },
        {
            ...new WASIShim().getImportObject(),
            gauge: { default: class {} },
            '[get]host-value': { default: () => 0 },
            '[set]host-value': { default: () => {} },
        },
    ).then(
        ({ cleanup }) => cleanup(),
        (error: unknown) => error,
    );
    assert.instanceOf(error, Error);
    assert.match((error as Error).message, /unexpectedly undefined instance import 'test:accessors\/properties'/);
});

test('direct optimized import bindings reject imported accessors', async () => {
    const bytes = await readFile(join(LOCAL_TEST_COMPONENTS_DIR, 'wit-accessors.wasm'));
    const error = await transpileBytes(bytes, { name: 'accessors', importBindings: 'direct-optimized' }).then(
        () => undefined,
        (error: unknown) => error,
    );
    assert.match(String((error as Error)?.message ?? error), /not supported with direct optimized import bindings/);
});
