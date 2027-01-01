import { join } from 'node:path';

import { suite, test, assert, beforeAll, afterAll, expect } from 'vitest';

import { setupAsyncTest } from '../helpers.js';
import {
    AsyncFunction,
    LOCAL_TEST_COMPONENTS_DIR,
    checkStreamTypedValues,
    checkStreamValues,
    toTypedArrayChunks,
    toTypedArrays,
} from '../common.js';
import { WASIShim } from '@bytecodealliance/preview2-shim/instantiation';

// NOTE: `high-*` components are the same component linked with all of its memory above 2GiB
suite.each(['stream-tx', 'high-stream-tx'])('stream<T> lifts (%s)', (name) => {
    let esModule, cleanup, getInstance, instance;

    class ExampleResource {
        #id;
        constructor(id) {
            this.#id = id;
        }
        getId() {
            return this.#id;
        }
    }

    beforeAll(async () => {
        const setupRes = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name,
                path: join(LOCAL_TEST_COMPONENTS_DIR, `${name}.wasm`),
                skipInstantiation: true,
            },
            jco: {
                transpile: {
                    extraArgs: {
                        minify: false,
                    },
                },
            },
        });

        esModule = setupRes.esModule;
        cleanup = setupRes.cleanup;

        // We use a completely shared instance because sibling re-entrance
        // is mediated by code in task.enter()
        instance = await esModule.instantiate(undefined, {
            ...new WASIShim().getImportObject(),
            'jco:test-components/resources': {
                ExampleResource,
            },
        });
        getInstance = () => Promise.resolve(instance);

        // NOTE: To use an explicitly new instance per-test, uncomment the lines below
        //
        // getInstance = async () => esModule.instantiate(undefined, {
        //     ...new WASIShim().getImportObject(),
        //     "jco:test-components/resources": {
        //         ExampleResource,
        //     },
        // });
    });

    afterAll(async () => {
        await cleanup();
    });

    test.concurrent('bool', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamBool, AsyncFunction);
        const vals = [true, false];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamBool(vals);
        await checkStreamValues({ stream, expectedValues: vals, typeName: 'bool' });
    });

    test.concurrent('u8/s8', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamU8, AsyncFunction);
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamS8, AsyncFunction);

        let vals = [0, 1, 255];
        let stream = await instance['jco:test-components/get-stream-async'].getStreamU8(vals);
        await checkStreamTypedValues({ stream, expected: new Uint8Array(vals), typeName: 'u8' });

        let invalidVals = [-1, 256];
        for (const invalid of invalidVals) {
            await expect(() => instance['jco:test-components/get-stream-async'].getStreamU8([invalid])).rejects.toThrow(
                /invalid u8 value/,
            );
        }

        vals = [-11, -22, -33, -128, 127];
        stream = await instance['jco:test-components/get-stream-async'].getStreamS8(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Int8Array, vals),
            typeName: 's8',
            assertEqFn: assert.deepEqual,
        });

        invalidVals = [-129, 128];
        for (const invalid of invalidVals) {
            await expect(() => instance['jco:test-components/get-stream-async'].getStreamS8([invalid])).rejects.toThrow(
                /invalid s8 value/,
            );
        }
    });

    test.concurrent('returned stream dispose drops the stream end', async () => {
        const instance = await getInstance();
        const dispose = Symbol.dispose || Symbol.for('dispose');
        const stream = await instance['jco:test-components/get-stream-async'].getStreamU8([1, 2, 3]);

        assert.isFunction(stream[dispose]);
        assert.doesNotThrow(() => stream[dispose]());
        assert.deepEqual(await stream.next(), { value: undefined, done: true });
    });

    // Regression test for stream read batching: a read with an explicit count
    // must transfer up to that many elements per canonical read, not one
    // element at a time
    test.concurrent('u8 reads are batched up to the requested count', async () => {
        const instance = await getInstance();
        const vals = Array.from({ length: 5000 }, (_, i) => i % 256);
        const stream = await instance['jco:test-components/get-stream-async'].getStreamU8(vals);

        const chunks = [];
        let total = 0;
        while (total < vals.length) {
            const { value, done } = await stream.read({ count: 4096 });
            if (done) {
                break;
            }
            assert.instanceOf(value, Uint8Array);
            chunks.push(value);
            total += value.length;
            // The guest writes all 5000 elements in a single write; reads of
            // count=4096 must complete in a small number of large chunks
            assert.isBelow(chunks.length, 10, 'too many reads: stream reads are not batching');
        }
        assert.strictEqual(total, vals.length);
        assert.isAtLeast(chunks[0].length, 1000, 'first read returned a small chunk despite count=4096');
        assert.deepEqual(new Uint8Array(chunks.flatMap((c) => [...c])), new Uint8Array(vals));
    });

    // Iterating a stream of bytes must read many per step, like a read with a count
    test.concurrent('iterating u8 gives chunks', async () => {
        const instance = await getInstance();
        const vals = Array.from({ length: 5000 }, (_, i) => i % 256);
        const stream = await instance['jco:test-components/get-stream-async'].getStreamU8(vals);

        const chunks = [];
        for await (const chunk of stream) {
            assert.instanceOf(chunk, Uint8Array);
            chunks.push(chunk);
            assert.isBelow(chunks.length, 10, 'too many steps: iteration is not reading in chunks');
        }
        assert.deepEqual(new Uint8Array(chunks.flatMap((c) => [...c])), new Uint8Array(vals));
    });

    test.concurrent('u16/s16', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamU16, AsyncFunction);
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamS16, AsyncFunction);

        let vals = [0, 100, 65535];
        let stream = await instance['jco:test-components/get-stream-async'].getStreamU16(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Uint16Array, vals),
            typeName: 'u16',
            assertEqFn: assert.deepEqual,
        });

        vals = [-32_768, 0, 32_767];
        stream = await instance['jco:test-components/get-stream-async'].getStreamS16(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Int16Array, vals),
            typeName: 's16',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('u32/s32', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamU32, AsyncFunction);
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamS32, AsyncFunction);

        let vals = [11, 22, 33];
        let stream = await instance['jco:test-components/get-stream-async'].getStreamU32(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Uint32Array, vals),
            typeName: 'u32',
            assertEqFn: assert.deepEqual,
        });

        vals = [-11, -22, -33];
        stream = await instance['jco:test-components/get-stream-async'].getStreamS32(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Int32Array, vals),
            typeName: 's32',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('u64/s64', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamU64, AsyncFunction);
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamS64, AsyncFunction);

        let vals = [0n, 100n, 65535n];
        let stream = await instance['jco:test-components/get-stream-async'].getStreamU64(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(BigUint64Array, vals),
            typeName: 'u64',
            assertEqFn: assert.deepEqual,
        });

        let invalidVals = [-1n, 18446744073709551616n];
        for (const invalid of invalidVals) {
            await expect(() =>
                instance['jco:test-components/get-stream-async'].getStreamU64([invalid]),
            ).rejects.toThrow(/invalid u64 value/);
        }

        vals = [-32_768n, 0n, 32_767n];
        stream = await instance['jco:test-components/get-stream-async'].getStreamS64(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(BigInt64Array, vals),
            typeName: 's64',
            assertEqFn: assert.deepEqual,
        });

        invalidVals = [-9223372036854775809n, 9223372036854775808n];
        for (const invalid of invalidVals) {
            await expect(() =>
                instance['jco:test-components/get-stream-async'].getStreamS64([invalid]),
            ).rejects.toThrow(/invalid s64 value/);
        }
    });

    test.concurrent('f32/f64', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamF64, AsyncFunction);
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamF32, AsyncFunction);

        let vals = [-300.01235, -1.5, -0.0, 0.0, 1.5, 300.01235];
        let stream = await instance['jco:test-components/get-stream-async'].getStreamF32(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Float32Array, vals),
            typeName: 'f32',
            assertEqFn: assert.deepEqual,
        });

        vals = [-300.01235, -1.5, -0.0, 0.0, 1.5, -300.01235];
        stream = await instance['jco:test-components/get-stream-async'].getStreamF64(vals);
        await checkStreamValues({
            stream,
            expectedValues: toTypedArrayChunks(Float64Array, vals),
            typeName: 'f64',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('string', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamString, AsyncFunction);

        const vals = ['hello', 'world', '!'];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamString(vals);
        await checkStreamValues({ stream, expectedValues: vals, typeName: 'string' });
    });

    test.concurrent('record', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamRecord, AsyncFunction);

        const vals = [
            { id: 1, idStr: 'one' },
            { id: 2, idStr: 'two' },
            { id: 3, idStr: 'three' },
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamRecord(vals);
        await checkStreamValues({ stream, expectedValues: vals, typeName: 'record', assertEqFn: assert.deepEqual });
    });

    test.concurrent('variant', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamVariant, AsyncFunction);

        // NOTE we *could* get less than the expected values?!?! need to test against
        // length of values we got back, because stream might return more/less?

        const vals = [
            { tag: 'maybe-u32', val: 123 },
            { tag: 'maybe-u32', val: null },
            { tag: 'float', val: 123.1 },
            { tag: 'str', val: 'string-value' },
            { tag: 'num', val: 1 },
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamVariant(vals);

        // Ensure first two values match
        await checkStreamValues({
            stream,
            expectedValues: [
                { tag: 'maybe-u32', val: 123 },
                { tag: 'maybe-u32', val: undefined },
            ],
            partial: true,
            typeName: 'variant<maybe-u32>',
            assertEqFn: assert.deepEqual,
        });

        // Check float member
        await checkStreamValues({
            stream,
            expectedValues: vals.slice(2, 3),
            typeName: 'variant<float>',
            partial: true,
            assertEqFn: (value, expected) => {
                {
                    assert.equal(value.tag, expected.tag);
                    assert.closeTo(value.val, expected.val, 0.00001);
                }
            },
        });

        // Check rest of values
        await checkStreamValues({
            stream,
            expectedValues: vals.slice(3),
            typeName: 'variant<rest>',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('variant layout', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamLayoutVariant, AsyncFunction);
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamVariantStringRecord, AsyncFunction);

        const variants = [{ tag: 'empty' }, { tag: 'name', val: 'payload-name' }];
        let stream = await instance['jco:test-components/get-stream-async'].getStreamLayoutVariant(variants);
        await checkStreamValues({
            stream,
            expectedValues: variants,
            typeName: 'layout-variant',
            assertEqFn: assert.deepEqual,
        });

        const records = [
            { kind: { tag: 'empty' }, name: 'empty-name' },
            { kind: { tag: 'name', val: 'kind-name' }, name: 'record-name' },
        ];
        stream = await instance['jco:test-components/get-stream-async'].getStreamVariantStringRecord(records);
        await checkStreamValues({
            stream,
            expectedValues: records,
            typeName: 'variant-string-record',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('tuple', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamTuple, AsyncFunction);

        const vals = [
            [0, 1, 'first'],
            [2, 3, 'second'],
            [3, 4, 'third'],
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamTuple(vals);
        await checkStreamValues({ stream, expectedValues: vals, typeName: 'tuple', assertEqFn: assert.deepEqual });
    });

    test.concurrent('tight tuple layout', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamTightTuple, AsyncFunction);

        const vals = [
            [1, 2, 0x01020304],
            [3, 4, 0x05060708],
            [255, 0, 0xffffffff],
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamTightTuple(vals);
        await checkStreamValues({
            stream,
            expectedValues: vals,
            typeName: 'tight-tuple',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('flags', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamFlags, AsyncFunction);

        const vals = [
            { first: true, second: false, third: false },
            { first: false, second: true, third: false },
            { first: false, second: false, third: true },
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamFlags(vals);
        await checkStreamValues({ stream, expectedValues: vals, typeName: 'flags', assertEqFn: assert.deepEqual });
    });

    test.concurrent('enum', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamEnum, AsyncFunction);

        const vals = ['first', 'second', 'third'];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamEnum(vals);
        await checkStreamValues({ stream, expectedValues: vals, typeName: 'enum', assertEqFn: assert.deepEqual });
    });

    test.concurrent('option<string>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamOptionString, AsyncFunction);

        const vals = ['present string', null];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamOptionString(vals);
        await checkStreamValues({
            stream,
            typeName: 'option<string>',
            assertEqFn: assert.deepEqual,
            expectedValues: ['present string', undefined],
        });
    });

    test.concurrent('list<u8>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamListU8, AsyncFunction);
        const vals = [[0x01, 0x02, 0x03, 0x04, 0x05], new Uint8Array([0x05, 0x04, 0x03, 0x02, 0x01]), []];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamListU8(vals);

        await checkStreamValues({
            stream,
            typeName: 'list<u8>',
            assertEqFn: assert.deepEqual,
            expectedValues: toTypedArrays(Uint8Array, vals),
        });
    });

    test.concurrent('list<string>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamListString, AsyncFunction);
        const vals = [['first', 'second', 'third'], []];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamListString(vals);
        await checkStreamValues({
            stream,
            expectedValues: vals,
            typeName: 'list<string>',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('list<u32, 5>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamFixedListU32, AsyncFunction);
        const vals = [
            [1, 2, 3, 4, 5],
            [0, 0, 0, 0, 0],
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamFixedListU32(vals);
        await checkStreamValues({
            stream,
            expectedValues: vals,
            typeName: 'list<u32, 5>',
            assertEqFn: assert.deepEqual,
        });
        // TODO: test misuse of fixed length list
    });

    test.concurrent('list<record>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamListRecord, AsyncFunction);
        const vals = [
            [{ id: 1, idStr: 'one' }],
            [
                { id: 1, idStr: 'one' },
                { id: 2, idStr: 'two' },
            ],
            [
                { id: 1, idStr: 'one' },
                { id: 2, idStr: 'two' },
                { id: 3, idStr: 'three' },
            ],
            [],
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamListRecord(vals);
        await checkStreamValues({
            stream,
            expectedValues: vals,
            typeName: 'list<record>',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('list<padded-record>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamListPaddedRecord, AsyncFunction);

        const vals = [
            [
                { id: 1, byte: 7 },
                { id: 2, byte: 8 },
            ],
            [
                { id: 0x01020304, byte: 255 },
                { id: 0x05060708, byte: 0 },
            ],
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamListPaddedRecord(vals);
        await checkStreamValues({
            stream,
            expectedValues: vals,
            typeName: 'list<padded-record>',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('result<string>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamResultString, AsyncFunction);
        const vals = [
            { tag: 'ok', val: 'present string' },
            { tag: 'err', val: 'nope' },
        ];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamResultString(vals);
        await checkStreamValues({
            stream,
            expectedValues: vals,
            typeName: 'result<string>',
            assertEqFn: assert.deepEqual,
        });
    });

    test.concurrent('example-resource', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamExampleResourceOwn, AsyncFunction);
        const disposeSymbol = Symbol.dispose || Symbol.for('dispose');

        const vals = [2, 1, 0];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamExampleResourceOwn(vals);
        const resources = [];
        const retrievedIds = [];
        for await (const resource of stream) {
            assert.isNotNull(resource);
            assert.instanceOf(resource, instance['jco:test-components/get-stream-async'].ExampleGuestResource);
            retrievedIds.push(resource.getId());
            resources.push(resource);
        }
        assert.deepEqual(retrievedIds, vals);

        const finished = await stream.next();
        assert.isTrue(finished.done);
        assert.isUndefined(finished.value);

        // NOTE: we have to pull all objects out of the stream and drop the stream,
        // *before* attempting to call async functions on the resources, to avoid
        // recursive re-entrancy into the same component instance
        //
        // We use the line below to *ensure* the stream is dropped, and
        // correspondingly (somewhat racily) that the async task the writer was undergoing is done.
        stream[disposeSymbol]();

        let numDisposed = 0;
        for (const resource of resources) {
            // NOTE: if runing async operations and sync operations too quickly, the sync operation *can*
            // fail to lock the component async state.
            const expectedID = resource.getId();
            assert.strictEqual(expectedID, await resource.getIdAsync());
            assert.doesNotThrow(() => resource[disposeSymbol]());
            numDisposed += 1;
            assert.strictEqual(
                instance['jco:test-components/get-stream-async'].getExampleResourceOwnDisposes(),
                numDisposed,
            );
        }
    });

    test.concurrent('example-resource#get-id', async () => {
        const instance = await getInstance();
        assert.instanceOf(
            instance['jco:test-components/get-stream-async'].getStreamExampleResourceOwnAttr,
            AsyncFunction,
        );
        const vals = [new ExampleResource(2), new ExampleResource(1), new ExampleResource(0)];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamExampleResourceOwnAttr(vals);

        await checkStreamValues({
            stream,
            typeName: 'example-resource#get-id (output)',
            expectedValues: [2, 1, 0],
        });
    });

    test.concurrent('stream<string>', async () => {
        const instance = await getInstance();
        assert.instanceOf(instance['jco:test-components/get-stream-async'].getStreamStreamString, AsyncFunction);
        const vals = ['first', 'third', 'second'];
        const stream = await instance['jco:test-components/get-stream-async'].getStreamStreamString(vals);
        for (const v of vals) {
            const { value: nestedStream, done } = await stream.next();
            assert.isFalse(done);
            let nestedRes = await nestedStream.next();
            assert.isFalse(nestedRes.done);
            assert.strictEqual(nestedRes.value, v);
            nestedRes = await nestedStream.next();
            assert.isTrue(nestedRes.done);
            assert.isUndefined(nestedRes.value);
        }

        // The stream should be done after expected streams are produced
        const { value, done } = await stream.next();
        assert.isTrue(done);
        assert.isUndefined(value);
    });
});

suite('storage len budgeting', () => {
    // see: https://github.com/bytecodealliance/jco/issues/1633
    test.concurrent('storage len budget during record lift', async () => {
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                path: join(LOCAL_TEST_COMPONENTS_DIR, 'byte-batch-producer.wasm'),
                imports: {
                    ...new WASIShim().getImportObject(),
                },
            },
            jco: {
                transpile: {
                    extraArgs: {
                        minify: false,
                    },
                },
            },
        });

        try {
            const stream = await instance['jco:test-components/byte-batch-example'].run();
            const vals = [];
            for await (const b of stream) {
                vals.push(b);
            }
            assert.deepStrictEqual(vals, [
                {
                    bytes: new Uint8Array([1, 2, 3]),
                    len: 3,
                    msg: 'example',
                },
            ]);
        } finally {
            await cleanup();
        }
    });
});
