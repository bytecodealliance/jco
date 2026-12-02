import assert from 'node:assert/strict';

/** Check delivery and disposal of a host iterator through the public stream entry. */
export async function testStreamIntrinsics({ load }) {
    const { genReadFnFromLowerableStream, initializeStreamTables } = await load('intrinsics/stream');
    const tables = initializeStreamTables();
    tables[0] = {};
    assert.equal(initializeStreamTables()[0], undefined);
    const lowerable = {
        Stream: class {},
        ReadableStream,
        asyncIteratorSymbol: Symbol.asyncIterator,
        iteratorSymbol: Symbol.iterator,
    };
    let closed = 0;
    async function* source() {
        try {
            yield Uint8Array.of(42);
        } finally {
            closed++;
        }
    }
    const read = genReadFnFromLowerableStream({ lowerable, disposeSymbol: Symbol.dispose }, source());
    assert.deepEqual(await read(), { value: Uint8Array.of(42), done: false });
    await read.drop();
    assert.equal((await read()).done, true);
    assert.equal(closed, 1);
}
