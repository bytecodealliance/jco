import { InMemoryFilesystemAdapter, WASIShim } from '@bytecodealliance/preview1-shim';
import { assert, expect, suite, test } from 'vitest';

import { KeyValueAdapter } from './fixtures/key-value-adapter.js';
import { guest, scratch, writeGuestFile } from './helpers.js';

suite('filesystem adapters', () => {
    test.concurrent('a custom adapter backs preopens with application storage', async () => {
        const adapter = new KeyValueAdapter();
        const store = adapter.create('notes', { 'a.txt': 'alpha' });
        const runtime = await guest({
            sandbox: { preopens: { '/mem': {} } },
            filesystem: { adapter, preopens: { '/kv': 'notes' } },
        });
        const { abi, wasi, bytes } = runtime;
        const at = scratch(bytes, 64);
        const to = scratch(bytes, 128);

        assert.strictEqual(new TextDecoder().decode(wasi.readFile('/kv', 'a.txt')), 'alpha');
        assert.strictEqual(writeGuestFile(runtime, 4, 'b.txt', 'beta'), 0);
        assert.strictEqual(new TextDecoder().decode(store.files.get('b.txt')), 'beta');
        assert.strictEqual(abi.path_rename(4, ...at('b.txt'), 4, ...to('c.txt')), 0);
        assert.deepEqual([...store.files.keys()], ['a.txt', 'c.txt']);
        assert.strictEqual(abi.path_unlink_file(4, ...at('a.txt')), 0);
        assert.deepEqual([...store.files.keys()], ['c.txt']);

        // The adapter's own errors reach the guest, and the shim's checks apply before it is called.
        assert.strictEqual(abi.path_create_directory(4, ...at('d')), 63);
        assert.strictEqual(abi.path_rename(4, ...at('c.txt'), 3, ...to('c.txt')), 75);
        assert.strictEqual(abi.path_open(4, 0, ...at('../a.txt'), 0, 2n, 0n, 0, 0), 76);
        assert.strictEqual(abi.path_open(4, 0, ...at('missing'), 0, 2n, 0n, 0, 0), 44);
    });

    test.concurrent('the in-memory adapter shares a mounted tree between shims', async () => {
        let changes = 0;
        const adapter = new InMemoryFilesystemAdapter({ onChange: () => changes++ });
        const tree = { 'in.txt': 'input' };
        const first = await guest({ filesystem: { adapter, preopens: { '/data': tree } } });
        assert.strictEqual(writeGuestFile(first, 3, 'out.txt', 'from the first guest'), 0);
        assert.ok(changes > 0);

        const second = new WASIShim({ filesystem: { adapter, preopens: { '/shared': tree } } });
        assert.strictEqual(
            new TextDecoder().decode(second.readFile('/shared', 'out.txt')),
            'from the first guest',
        );
        // The tree object itself is a template and is not modified.
        assert.deepEqual(Object.keys(tree), ['in.txt']);
        // Each `sandbox.preopens` entry still gets its own copy.
        const copy = new WASIShim({ sandbox: { preopens: { '/d': tree } } });
        expect(() => copy.readFile('/d', 'out.txt')).toThrow(
            expect.objectContaining({ code: 'ENOENT' }),
        );
    });

    test.concurrent('a mount name may not appear in both sandbox and filesystem preopens', () => {
        const adapter = new InMemoryFilesystemAdapter();
        assert.throws(
            () =>
                new WASIShim({
                    sandbox: { preopens: { '/a': {} } },
                    filesystem: { adapter, preopens: { '/a': {} } },
                }),
            TypeError,
            /configured twice/,
        );
    });
});
