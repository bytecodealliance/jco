import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { WASIShim } from '@bytecodealliance/preview1-shim/browser';
import { WASIShim as Native } from '@bytecodealliance/preview1-shim/node';
import { assert, suite, test } from 'vitest';

import { REACTOR, reactor, withTmpDir } from './helpers.js';

const HOSTS = [
    { name: 'memory', Shim: WASIShim },
    { name: 'node', Shim: Native },
];

/** Each case names a call on the files `f`, `d/` and `e/` below the preopen, and its errno. */
const PATH_ERRORS = [
    [
        'open new/ with O_CREAT',
        31,
        (abi, at) => abi.path_open(3, 0, ...at('new/'), 1, 2n, 0n, 0, 0),
    ],
    ['open d/ with O_CREAT', 31, (abi, at) => abi.path_open(3, 0, ...at('d/'), 1, 2n, 0n, 0, 0)],
    ['rename f to g/', 54, (abi, at) => abi.path_rename(3, ...at('f'), 3, ...at('g/', 96))],
    ['rename f to d/', 54, (abi, at) => abi.path_rename(3, ...at('f'), 3, ...at('d/', 96))],
    [
        'symlink to an absolute path',
        63,
        (abi, at) => abi.path_symlink(...at('/abs'), 3, ...at('l', 96)),
    ],
    ['unlink .', 31, (abi, at) => abi.path_unlink_file(3, ...at('.'))],
    ['mkdir e/..', 20, (abi, at) => abi.path_create_directory(3, ...at('e/..'))],
    ['rmdir e/..', 55, (abi, at) => abi.path_remove_directory(3, ...at('e/..'))],
    ['rmdir e/.', 28, (abi, at) => abi.path_remove_directory(3, ...at('e/.'))],
    ['rename . to g', 10, (abi, at) => abi.path_rename(3, ...at('.'), 3, ...at('g', 96))],
    ['link f to g/', 44, (abi, at) => abi.path_link(3, 0, ...at('f'), 3, ...at('g/', 96))],
    [
        'open a missing directory',
        44,
        (abi, at) => abi.path_open(3, 0, ...at('zz/'), 0, 2n, 0n, 0, 0),
    ],
    [
        'open .. above the mount',
        76,
        (abi, at) => abi.path_open(3, 0, ...at('../x'), 0, 2n, 0n, 0, 0),
    ],
];

suite('memory and Node.js hosts behave alike', () => {
    test.concurrent.for(HOSTS)('$name: a reactor initializes once', async ({ Shim }) => {
        const memory = new WebAssembly.Memory({ initial: 1 });
        const instance = await WebAssembly.instantiate(REACTOR, { host: { memory } });
        const wasi = new Shim();
        wasi.initialize(instance);
        assert.strictEqual(new DataView(memory.buffer).getUint32(0, true), 1234);
        assert.throws(() => wasi.initialize(instance));
    });

    test.concurrent.for(HOSTS.flatMap(({ name }) => PATH_ERRORS.map((entry) => [name, ...entry])))(
        '%s: %s reports errno %i',
        ([name, , errno, call]) =>
            withTmpDir(async (root) => {
                await writeFile(join(root, 'f'), 'x');
                await mkdir(join(root, 'd'));
                await mkdir(join(root, 'e'));
                const tree = name === 'memory' ? { f: 'x', d: {}, e: {} } : root;
                const { Shim } = HOSTS.find((host) => host.name === name);
                const { abi, bytes } = await reactor(Shim, {
                    sandbox: { preopens: { '/': tree } },
                });
                const at = (text, offset = 64) => {
                    const data = new TextEncoder().encode(text);
                    bytes.set(data, offset);
                    return [offset, data.length];
                };
                assert.strictEqual(call(abi, at), errno);
            }),
    );

    test.concurrent.for(HOSTS)('$name: CPU-time clocks are supported', async ({ name, Shim }) => {
        const before = process.hrtime.bigint();
        const { abi, view } = await reactor(Shim);
        for (const id of [2, 3]) {
            assert.strictEqual(abi.clock_res_get(id, 0), 0);
            assert.strictEqual(abi.clock_time_get(id, 0n, 8), 0);
            if (name === 'memory') {
                // The in-memory host bounds CPU time by the time elapsed since it was created.
                const first = view.getBigUint64(8, true);
                assert.strictEqual(abi.clock_time_get(id, 0n, 8), 0);
                assert.ok(view.getBigUint64(8, true) >= first);
                assert.ok(view.getBigUint64(8, true) <= process.hrtime.bigint() - before);
            }
        }
    });
});
