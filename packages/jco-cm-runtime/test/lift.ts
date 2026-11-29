import { createPair as createStreamPair } from './stream-helpers.js';
import { expect, test } from 'vitest';
import * as lift from '../src/intrinsics/lift.js';
import { initializeUtf8Decoder } from '../src/intrinsics/string.js';
import { stringDecoders } from './string-helpers.js';
import { initializeEndianness } from '../src/intrinsics/core.js';
import { create as createErrorContext } from './error-context-helpers.js';
import { create as createFuture } from './future-helpers.js';
import { createFuture as createFuturePair } from '../src/intrinsics/future/state.js';
import type { TaskLiftContext, TaskLiftFn, LiftVariantMeta, LiftFutureContext } from '../src/runtime.js';

test.concurrent.each([
    [[0xff], 'invalid utf-8'],
    [[0xc0, 0x80], 'invalid utf-8'],
    [[0xed, 0xa0, 0x80], 'invalid utf-8'],
    [[0xf4, 0x90, 0x80, 0x80], 'invalid utf-8'],
    [[0xe2, 0x28], 'invalid utf-8'],
    [[0xe2, 0x82], 'incomplete utf-8 byte sequence'],
    [[0xf0, 0x9f, 0x9a], 'incomplete utf-8 byte sequence'],
])('UTF8 decoding traps for %j', (bytes, message) => {
    class RuntimeError extends Error {}
    const input = new Uint8Array([0x61, ...(bytes as number[]), 0x62]);
    const decode = () =>
        lift.decodeUtf8(RuntimeError, initializeUtf8Decoder(), new DataView(input.buffer, 1, input.length - 2));
    expect(decode).toThrow(RuntimeError);
    expect(decode).toThrow(message as string);
});

test.concurrent('short UTF8 byte slices use the same Unicode and trap rules as the full codec', () => {
    const decoder = initializeUtf8Decoder();
    const encoder = new TextEncoder();
    const decode = (view: Uint8Array) => lift.decodeUtf8(WebAssembly.RuntimeError, decoder, view, true);
    for (const text of ['', '\0', 'id', 'a'.repeat(32), 'b'.repeat(33), 'abcé', '\ufeffx', '🚀']) {
        const padded = encoder.encode('[' + text + ']');
        expect(decode(padded.subarray(1, -1))).toBe(text);
    }
    for (let offset = 0; offset < 32; offset++) {
        const prefix = 'a'.repeat(offset);
        expect(decode(encoder.encode(prefix + 'é'))).toBe(prefix + 'é');
        expect(() => decode(Uint8Array.of(...encoder.encode(prefix), 0xc2))).toThrow('incomplete utf-8 byte sequence');
    }
    expect(() => decode(Uint8Array.of(97, 0xff))).toThrow('invalid utf-8');
    expect(() => decode(Uint8Array.of(97, 0xc2))).toThrow('incomplete utf-8 byte sequence');
    const custom = { decode: () => 'provided' };
    expect(lift.decodeUtf8(WebAssembly.RuntimeError, custom, encoder.encode('id'))).toBe('provided');
});

test.concurrent('UTF8 decoding preserves the codec receiver and provider errors', () => {
    const codec = initializeUtf8Decoder();
    const providerError = new TypeError('provider failed');
    const decoder = {
        fail: false,
        decode(input: ArrayBufferLike | ArrayBufferView) {
            expect(this).toBe(decoder);
            if (this.fail) {
                throw providerError;
            }
            return codec.decode(input);
        },
    };
    const input = new TextEncoder().encode('hé 🚀');
    expect(lift.decodeUtf8(WebAssembly.RuntimeError, decoder, input.buffer)).toBe('hé 🚀');
    decoder.fail = true;
    expect(() => lift.decodeUtf8(WebAssembly.RuntimeError, decoder, input)).toThrow(providerError);
    const otherError = new Error('codec failed');
    expect(() =>
        lift.decodeUtf8(
            WebAssembly.RuntimeError,
            {
                decode() {
                    throw otherError;
                },
            },
            new Uint8Array([0xff]),
        ),
    ).toThrow(otherError);
});

function direct(params: unknown[]): TaskLiftContext {
    return { componentIdx: 0, params, useDirectParams: true };
}
function indirect(buffer: ArrayBuffer, storagePtr = 0, storageLen = buffer.byteLength): TaskLiftContext {
    return { componentIdx: 0, params: [], memory: { buffer }, storagePtr, storageLen };
}
const primitives: [string, TaskLiftFn, number | bigint, unknown, number, string][] = [
    ['bool', lift.liftFlatBool, 2, true, 1, 'setUint8'],
    ['s8', lift.liftFlatS8, 0xff80, -128, 1, 'setInt8'],
    ['u8', lift.liftFlatU8, 0x1ff, 255, 1, 'setUint8'],
    ['s16', lift.liftFlatS16, 0x18000, -32768, 2, 'setInt16'],
    ['u16', lift.liftFlatU16, -1, 65535, 2, 'setUint16'],
    ['s32', lift.liftFlatS32, -2147483648, -2147483648, 4, 'setInt32'],
    ['u32', lift.liftFlatU32, -1, 0xffffffff, 4, 'setUint32'],
    ['s64', lift.liftFlatS64, -9223372036854775808n, -9223372036854775808n, 8, 'setBigInt64'],
    ['u64', lift.liftFlatU64, -1n, 0xffffffffffffffffn, 8, 'setBigUint64'],
    ['f32', lift.liftFlatFloat32, 1.25, 1.25, 4, 'setFloat32'],
    ['f64', lift.liftFlatFloat64, -1.5, -1.5, 8, 'setFloat64'],
    ['char', lift.liftFlatChar, 65, 'A', 4, 'setUint32'],
];
test.concurrent.each(primitives)(
    '%s preserves direct and indirect values, cursors and storage traps',
    (_name, fn, input, expected, size, setter) => {
        const ctx = direct([input, 123]);
        expect(fn(ctx)).toEqual([expected, ctx]);
        expect(ctx.params).toEqual([123]);
        expect(() => fn(direct([]))).toThrow();
        const buffer = new ArrayBuffer(16);
        (
            new DataView(buffer)[setter as 'setFloat64'] as (
                offset: number,
                value: never,
                littleEndian?: boolean,
            ) => void
        ).call(new DataView(buffer), 0, input as never, true);
        const memory = indirect(buffer, 0, size);
        expect(fn(memory)).toEqual([expected, memory]);
        expect(memory.storagePtr).toBe(size);
        expect(memory.storageLen).toBe(0);
        expect(() => fn(indirect(buffer, 0, size - 1))).toThrow(/insufficient storage/);
    },
);

test.concurrent('UTF8 and UTF16 use selected decoders for direct and indirect representations', () => {
    const strings = stringDecoders();
    const buffer = new ArrayBuffer(64);
    new Uint8Array(buffer).set(new TextEncoder().encode('hé'), 16);
    const dv = new DataView(buffer);
    dv.setUint32(4, 16, true);
    dv.setUint32(8, 3, true);
    const ctx = direct([16, 3, 99]);
    ctx.memory = { buffer };
    ctx.stringEncoding = 'utf8';
    expect(lift.liftFlatStringAny(strings, ctx)[0]).toBe('hé');
    expect(ctx.params).toEqual([99]);
    const fromMemory = indirect(buffer, 3);
    expect(lift.liftFlatStringUTF8(strings, fromMemory)[0]).toBe('hé');
    expect(fromMemory.storagePtr).toBe(12);
    new Uint16Array(buffer, 24, 2).set([0xd83d, 0xde80]);
    const unicode = direct([24, 2]);
    unicode.memory = { buffer };
    expect(lift.liftFlatStringUTF16(strings, unicode)[0]).toBe('🚀');
    expect(() => lift.liftFlatStringAny(strings, { ...ctx, stringEncoding: 'bad' })).toThrow(
        /unsupported string encoding/,
    );
});

test.concurrent.each([
    ['utf8', [60, 8], /out of bounds/],
    ['utf8', [65, 0], /out of bounds/],
    ['utf8', [0, -1], /out of bounds/],
    ['utf16', [60, 3], /out of bounds/],
    ['utf16', [1, 1], /unaligned pointer/],
    ['utf8', [0, 1], /invalid utf-8/],
] as const)(
    'a %s string at %j traps instead of reading outside memory or malformed bytes',
    (stringEncoding, at, trap) => {
        const strings = stringDecoders();
        const buffer = new ArrayBuffer(64);
        new Uint8Array(buffer)[0] = 0xff;
        new DataView(buffer).setUint32(8, at[0], true);
        new DataView(buffer).setUint32(12, at[1] >>> 0, true);
        const fromParams = () =>
            lift.liftFlatStringAny(strings, { ...direct([...at]), memory: { buffer }, stringEncoding });
        expect(fromParams).toThrow(WebAssembly.RuntimeError);
        expect(fromParams).toThrow(trap);
        if (at[1] >= 0) {
            const fromMemory = () => lift.liftFlatStringAny(strings, { ...indirect(buffer, 8), stringEncoding });
            expect(fromMemory).toThrow(WebAssembly.RuntimeError);
            expect(fromMemory).toThrow(trap);
        }
    },
);

test.concurrent('record and tuple restore their storage budgets after callbacks replace the cursor', () => {
    const field: TaskLiftFn = (ctx) => [42, { ...ctx, storagePtr: 1, storageLen: 999 }];
    const record = lift.liftFlatRecord({ fieldMetas: [['answer', field, 4, 4]], size32: 8, align32: 4 });
    const ctx = indirect(new ArrayBuffer(16), 0, 8);
    const [value, next] = record(ctx);
    expect(value).toEqual({ answer: 42 });
    expect(next.storagePtr).toBe(8);
    expect(next.storageLen).toBe(4);
    expect(next).not.toBe(ctx);
    const tuple = lift.liftFlatTuple({ elemLiftFns: [[field, 4, 4]], size32: 8, align32: 4 });
    const [values, tupleCtx] = tuple(indirect(new ArrayBuffer(16), 0, 8));
    expect(values).toEqual([42]);
    expect(tupleCtx.storagePtr).toBe(8);
    expect(tupleCtx.storageLen).toBe(4);
});
function variant(): LiftVariantMeta {
    return {
        caseMetas: [
            ['none', null, 0, 1, 0, []],
            ['some', lift.liftFlatFloat32, 4, 4, 1, ['f32']],
        ],
        variantSize32: 8,
        variantAlign32: 4,
        variantPayloadOffset32: 4,
        variantFlatCount: 2,
        variantPayloadFlatTypes: ['i32'],
    };
}
test.concurrent('variant, option and result preserve joined float bits and padding', () => {
    const context = lift.initializeLiftVariant();
    expect(context.scratch).not.toBe(lift.initializeLiftVariant().scratch);
    const ctx = direct([1, 0x3f800000, 99]);
    expect(lift.liftFlatVariant(context, variant())(ctx)[0]).toEqual({ tag: 'some', val: 1 });
    expect(ctx.params).toEqual([99]);
    expect(lift.liftFlatOption(context, variant())(direct([0, 0]))[0]).toBeUndefined();
    expect(lift.liftFlatOption(context, variant())(direct([1, 0x40000000]))[0]).toBe(2);
    expect(lift.liftFlatResult(context, variant())(direct([0, 0]))[0]).toEqual({ tag: 'none', val: undefined });
    const meta = variant();
    meta.isEnum = true;
    expect(
        lift.liftFlatEnum(context, {
            ...meta,
            caseMetas: [
                ['none', null, 1, 1, 1, []],
                ['some', null, 1, 1, 1, []],
            ],
            variantFlatCount: 1,
        })(direct([0]))[0],
    ).toBe('none');
    const memory = new ArrayBuffer(16);
    new DataView(memory).setUint8(0, 1);
    new DataView(memory).setFloat32(4, 3.5, true);
    expect(lift.liftFlatVariant(context, variant())(indirect(memory))[0]).toEqual({ tag: 'some', val: 3.5 });
});
test.concurrent('lists preserve direct/indirect pointer budgets, typed results and bounds checks', () => {
    const memory = new ArrayBuffer(64),
        dv = new DataView(memory);
    dv.setUint32(0, 16, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(16, 17, true);
    dv.setUint32(20, 23, true);
    const fn = lift.liftFlatList(
        { RuntimeError: WebAssembly.RuntimeError, littleEndian: initializeEndianness() },
        { elemLiftFn: lift.liftFlatU32, elemSize32: 4, elemAlign32: 4, typedArray: Uint32Array },
    );
    const ctx = direct([16, 2, 99]);
    ctx.memory = { buffer: memory };
    expect(fn(ctx)[0]).toEqual(new Uint32Array([17, 23]));
    expect(ctx.useDirectParams).toBe(true);
    expect(ctx.params).toEqual([99]);
    expect(ctx.storagePtr).toBeUndefined();
    const fromMemory = indirect(memory, 0, 8);
    expect(fn(fromMemory)[0]).toEqual(new Uint32Array([17, 23]));
    expect(fromMemory.storagePtr).toBe(8);
    expect(fromMemory.storageLen).toBe(8);
    expect(() => fn({ ...ctx, params: [60, 2] })).toThrow(WebAssembly.RuntimeError);
    expect(() => fn({ ...ctx, params: [17, 2] })).toThrow(/not aligned/);
    const known = lift.liftFlatList(
        { RuntimeError: Error, littleEndian: initializeEndianness() },
        { elemLiftFn: lift.liftFlatU32, elemSize32: 4, elemAlign32: 4, knownLen: 2 },
    );
    expect(known(direct([4, 5, 6]))[0]).toEqual([4, 5]);
});
test.concurrent.each([false, true])(
    'numeric list copies preserve ownership and cursor with known length = %s',
    (known) => {
        const buffer = new ArrayBuffer(32);
        new Uint32Array(buffer, 8, 2).set([17, 23]);
        const fn = lift.liftFlatList(
            { RuntimeError: WebAssembly.RuntimeError, littleEndian: initializeEndianness() },
            {
                elemLiftFn: () => {
                    throw new Error('numeric elements must be copied together');
                },
                elemSize32: 4,
                elemAlign32: 4,
                typedArray: Uint32Array,
                knownLen: known ? 2 : undefined,
            },
        );
        const ctx = known ? indirect(buffer, 8, 24) : { ...direct([8, 2]), memory: { buffer } };
        const [result, next] = fn(ctx);
        expect(result).toEqual(new Uint32Array([17, 23]));
        expect((result as Uint32Array).buffer.byteLength).toBe(8);
        expect(next.storagePtr).toBe(known ? 16 : undefined);
        expect(next.storageLen).toBe(known ? 24 : undefined);
        (result as Uint32Array).fill(0);
        expect(new Uint32Array(buffer, 8, 2)).toEqual(new Uint32Array([17, 23]));
    },
);

test.concurrent.each([
    ['u8', Uint8Array, 1],
    ['u16', Uint16Array, 2],
    ['u32', Uint32Array, 4],
    ['f64', Float64Array, 8],
] as const)('numeric list of %s is copied out of memory within its bounds and alignment', (_name, typedArray, size) => {
    const buffer = new ArrayBuffer(64);
    new Uint8Array(buffer).forEach((_, index, bytes) => (bytes[index] = index + 1));
    const fn = lift.liftFlatList(
        { RuntimeError: WebAssembly.RuntimeError, littleEndian: true },
        {
            elemLiftFn: () => {
                throw new Error('numeric elements must be copied together');
            },
            elemSize32: size,
            elemAlign32: size,
            typedArray,
        },
    );
    const liftAt = (ptr: number, len: number) => fn({ ...direct([ptr, len]), memory: { buffer } })[0];

    // The result holds the list's bytes and nothing else of the memory.
    const expected = new typedArray(buffer.slice(16, 16 + 3 * size));
    const result = liftAt(16, 3) as InstanceType<typeof typedArray>;
    expect(result).toBeInstanceOf(typedArray);
    expect(result).toEqual(expected);
    expect(result.byteOffset).toBe(0);
    expect(result.buffer.byteLength).toBe(3 * size);

    // It is a copy: later writes to memory do not reach it.
    new Uint8Array(buffer).fill(0xff);
    expect(result).toEqual(expected);

    // An empty list may sit at the very end of memory, and the last element may end there.
    expect(liftAt(64, 0)).toEqual(new typedArray(0));
    expect((liftAt(64 - size, 1) as ArrayLike<unknown>).length).toBe(1);

    // Past the end it traps, whatever the length.
    for (const [ptr, len] of [
        [64 - size, 2],
        [64, 1],
        [64 + size, 0],
        [0, 64 / size + 1],
        [0, -1],
    ]) {
        expect(() => liftAt(ptr, len)).toThrow(WebAssembly.RuntimeError);
        expect(() => liftAt(ptr, len)).toThrow('out of bounds memory access');
    }

    // A pointer off the element alignment is a TypeError, also for an empty list.
    if (size > 1) {
        for (const len of [0, 1]) {
            expect(() => liftAt(17, len)).toThrow(TypeError);
            expect(() => liftAt(17, len)).toThrow('list pointer [17] is not aligned to ' + size);
        }
    }
});

test.concurrent('numeric list lifted from a shared memory is an unshared copy', () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    new Uint32Array(memory.buffer, 8, 2).set([17, 23]);
    const fn = lift.liftFlatList(
        { RuntimeError: WebAssembly.RuntimeError, littleEndian: true },
        { elemLiftFn: lift.liftFlatU32, elemSize32: 4, elemAlign32: 4, typedArray: Uint32Array },
    );
    const [result] = fn({ ...direct([8, 2]), memory });

    // The copy has an ordinary buffer of its own, where a slice of the memory's buffer was shared.
    expect(result).toEqual(new Uint32Array([17, 23]));
    expect((result as Uint32Array).buffer).toBeInstanceOf(ArrayBuffer);
    new Uint32Array(memory.buffer, 8, 2).fill(0);
    expect(result).toEqual(new Uint32Array([17, 23]));
});

test.concurrent.each([1, 4])(
    'big-endian numeric list lifting uses element conversion only for multi-byte values (%s)',
    (size) => {
        const buffer = new ArrayBuffer(16);
        const view = new DataView(buffer);
        view.setUint32(0, 17, true);
        view.setUint32(size, 23, true);
        let reads = 0;
        const fn = lift.liftFlatList(
            { RuntimeError: WebAssembly.RuntimeError, littleEndian: false },
            {
                elemLiftFn: (ctx) => {
                    reads++;
                    return (size === 1 ? lift.liftFlatU8 : lift.liftFlatU32)(ctx);
                },
                elemSize32: size,
                elemAlign32: size,
                typedArray: size === 1 ? Uint8Array : Uint32Array,
            },
        );
        const [result] = fn({ ...direct([0, 2]), memory: { buffer } });
        expect(Array.from(result as Uint8Array | Uint32Array)).toEqual([17, 23]);
        expect(reads).toBe(size === 1 ? 0 : 2);
    },
);

test.concurrent('map and flags consume their original layouts and selected bigint policy', () => {
    const buffer = new ArrayBuffer(64),
        dv = new DataView(buffer);
    dv.setUint32(16, 7, true);
    dv.setUint32(20, 42, true);
    const fn = lift.liftFlatMap({
        keyLiftFn: lift.liftFlatU32,
        valueLiftFn: lift.liftFlatU32,
        entrySize32: 8,
        valueOffset32: 4,
    });
    const ctx = direct([16, 1, 99]);
    ctx.memory = { buffer };
    expect(fn(ctx)[0]).toEqual(new Map([[7, 42]]));
    expect(ctx.params).toEqual([99]);
    expect(ctx.useDirectParams).toBe(true);
    const meta = { names: ['a', 'b'], size32: 1, align32: 1, intSizeBytes: 1 };
    expect(lift.liftFlatFlags({ asBigInt: false }, meta)(direct([2]))[0]).toEqual({ a: false, b: true });
    expect(lift.liftFlatFlags({ asBigInt: true }, meta)(direct([0xff]))[0]).toBe(3n);
});
test.concurrent('owned resources use their lazy class and explicit live resource capability', () => {
    let calls = 0;
    const fn = lift.liftFlatOwn({
        componentIdx: 0,
        tableIdx: 3,
        classNameFn: () => {
            calls++;
            return class Resource {};
        },
        createResourceFn: (handle) => ({ handle }),
    });
    expect(calls).toBe(0);
    expect(fn(direct([17]))[0]).toEqual({ handle: 17 });
    const ctx = direct([23]);
    ctx.liftResource = (handle, tableIdx) => ({ handle, tableIdx });
    expect(fn(ctx)[0]).toEqual({ handle: 23, tableIdx: 3 });
    expect(() => fn({ ...direct([1]), componentIdx: 1 })).toThrow(/invalid component/);
    expect(() => lift.liftFlatBorrow(0, 0, null, [], 0, 0)).toThrow(/borrowed resources is not supported/);
});

test.concurrent('future lifts return the pending promise, reject unreadable ends and deliver a later write', async () => {
    const selected = createFuture();
    const state = selected.addTable(0, 2);
    const pair = createFuturePair(selected.creation, state, { tableIdx: 2, elemMeta: { align32: 4, isNumeric: true } });
    const read = pair.readEnd;
    const promise = read.promise();
    const fn = lift.liftFlatFuture(selected.ends, { componentIdx: 0, futureTableIdx: 2 });
    expect(read.getPendingBufferMeta().buffer).toBeUndefined();
    expect(fn(direct([read.waitableIdx()]))[0]).toBe(promise);
    read.setCopyState(selected.FutureEnd.CopyState.DONE);
    expect(() => fn(direct([read.waitableIdx()]))).toThrow(/previous read succeeded/);
    read.setCopyState(selected.FutureEnd.CopyState.IDLE);
    read.getWaitable().join({ addWaitable() {}, removeWaitable() {} });
    expect(() => fn(direct([read.waitableIdx()]))).toThrow(/waitable set/);
    read.getWaitable().join(null);
    const malformed = {
        ...selected.ends,
        tables: { 2: { componentIdx: 0, table: null } },
    } as unknown as LiftFutureContext;
    expect(() =>
        lift.liftFlatFuture(malformed, { componentIdx: 0, futureTableIdx: 2 })(direct([read.waitableIdx()])),
    ).toThrow(/table \[2\]/);
    const received = Promise.resolve(promise);
    await pair.writeEnd.hostWrite({ value: 42, stringEncoding: 'utf8' });
    expect(await received).toBe(42);
    read.drop();
    pair.writeEnd.drop();
});

test.concurrent('stream lifts trap on unreadable ends and return an external stream that owns the read end', () => {
    const streams = createStreamPair(3);
    class SelectedTrap extends Error {}
    const streamLift = lift.liftFlatStream(
        { ...streams.ends, RuntimeError: SelectedTrap, Stream: streams.Stream },
        { componentIdx: 0, streamTableIdx: 3 },
    );
    expect(() => streamLift(direct([0]))).toThrow(SelectedTrap);
    expect(() => streamLift(direct([streams.writeIdx]))).toThrow(SelectedTrap);
    streams.read.setCopyState(streams.StreamEnd.CopyState.ASYNC_COPYING);
    expect(() => streamLift(direct([streams.readIdx]))).toThrow(SelectedTrap);
    streams.read.setCopyState(streams.StreamEnd.CopyState.IDLE);
    const lifted = lift.liftFlatStream(
        { ...streams.ends, Stream: streams.Stream },
        { componentIdx: 0, streamTableIdx: 3 },
    )(direct([streams.readIdx]))[0];
    expect(lifted).toBeInstanceOf(streams.Stream);
    expect((lifted as Record<symbol, unknown>)[streams.core.symbolResourceRep]).toBe(streams.read.globalStreamMapRep());
    (lifted as Record<symbol, () => void>)[streams.core.symbolDispose]();
    expect(streams.read.isDropped()).toBe(true);
    streams.write.getPendingEvent();
    streams.write.drop();
});

test.concurrent('error-context lifting transfers local ownership to the actual global table', () => {
    const store = createErrorContext();
    const { errorContext, core, lookup, component } = store;
    const context = {
        globalTable: errorContext.GlobalErrorContextTable,
        lookup,
        local: { localTables: errorContext.localTables, RepTable: core.RepTable },
    };
    errorContext.errCtxGetLocalTable(0, 2, { upsert: true });
    const waitable = errorContext.errCtxNew(
        { componentIdx: 0, localTableIdx: 2, readStrFn: () => 'lifted error' },
        0,
        0,
    );
    const state = component.getOrCreateAsyncState(0);
    const local = state.handles.get(waitable) as import('../src/runtime.js').LocalErrorContext;
    const ctx = direct([local.localIdx, 99]);
    expect(lift.liftFlatErrorContext(context, 2, ctx)[0]).toBe(local.globalRep);
    expect(ctx.params).toEqual([99]);
    expect(local.refCount).toBe(0);
    expect(errorContext.GlobalErrorContextTable.get().get(local.globalRep)!.refCount).toBe(2);
    expect(() => lift.liftFlatErrorContext(context, 2, indirect(new ArrayBuffer(8)))).toThrow(/not yet implemented/);
});

test.concurrent.each([false, true])(
    'compact strings preserve direct=%s operands and cursor state',
    (useDirectParams) => {
        const context = stringDecoders();
        for (const [text, bytes, taggedLength] of [
            ['A\u0080ÿ', [65, 128, 255], 3],
            ['🚀', [0x3d, 0xd8, 0x80, 0xde], 0x80000002],
        ] as const) {
            const buffer = new ArrayBuffer(32);
            new Uint8Array(buffer, 8, bytes.length).set(bytes);
            const view = new DataView(buffer);
            view.setUint32(0, 8, true);
            view.setUint32(4, taggedLength, true);
            const ctx = useDirectParams
                ? { ...direct([8, taggedLength, 73]), memory: { buffer } }
                : indirect(buffer, 0, 8);
            ctx.stringEncoding = 'compact-utf16';
            expect(lift.liftFlatStringAny(context, ctx)).toEqual([text, ctx]);
            if (useDirectParams) {
                expect(ctx.params).toEqual([73]);
            } else {
                expect(ctx.storagePtr).toBe(8);
                expect(ctx.storageLen).toBe(0);
            }
        }
    },
);

test.concurrent('compact lifts retain malformed UTF16 and alignment checks', () => {
    const context = stringDecoders();
    const buffer = new ArrayBuffer(16);
    new DataView(buffer).setUint16(8, 0xd800, true);
    for (const params of [
        [8, 0x80000001],
        [9, 1],
        [16, 1],
    ]) {
        const ctx = { ...direct(params), memory: { buffer }, stringEncoding: 'compact-utf16' };
        expect(() => lift.liftFlatStringAny(context, ctx)).toThrow();
    }
});
