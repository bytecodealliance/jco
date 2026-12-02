import assert from 'node:assert/strict';

/** Stop one store with an owned channel while a second store remains runnable. */
export async function testComponentIntrinsics({ load }) {
    const api = await load('intrinsics/component');
    const { initializeRepTableClass } = await load('intrinsics/core');
    const RepTable = initializeRepTableClass({ RuntimeError: WebAssembly.RuntimeError });
    function store() {
        return {
            storeTrap: api.initializeStoreTrap(),
            storeAsyncState: api.initializeStoreAsyncState(),
            asyncState: api.initializeComponentAsyncStates(),
            tasks: new Map(),
            channels: [new RepTable({ target: 'channels' })],
            RepTable,
            RuntimeError: WebAssembly.RuntimeError,
            symbolDispose: Symbol.dispose,
        };
    }
    const first = store(),
        second = store();
    let stops = 0;
    first.channels[0].insert({
        onInstanceStop() {
            stops++;
        },
    });
    api.stopInstance(first);
    api.stopInstance(first);
    await api.whenIdle(first);
    assert.equal(stops, 1);
    assert.match(first.storeTrap.error.message, /stopped/);
    assert.equal(second.storeTrap.error, null);
    await api.whenIdle(second);
}
