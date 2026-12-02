import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { WASIShim as Native } from '@bytecodealliance/preview1-shim/node';
import { assert, suite, test } from 'vitest';

import { MESSAGE, fixturePath, reactor, runNode, scratch, withTmpDir } from './helpers.js';

suite('Node.js host', () => {
    test.concurrent('a command reads a host preopen and writes to the process stdout', () =>
        withTmpDir(async (dir) => {
            await writeFile(join(dir, 'message'), MESSAGE);
            const result = await runNode(`
                import { readFileSync } from 'node:fs';
                import { WASIShim } from '@bytecodealliance/preview1-shim/node';
                const wasi = new WASIShim({ sandbox: { preopens: { '/': ${JSON.stringify(dir)} } } });
                const module = new WebAssembly.Module(readFileSync(${JSON.stringify(fixturePath('command'))}));
                process.exitCode = wasi.start(new WebAssembly.Instance(module, wasi.getImportObject()));
            `);
            assert.strictEqual(result.stderr, '');
            assert.strictEqual(result.stdout, MESSAGE);
            assert.strictEqual(result.status, 17);
        }));

    test.concurrent('reads the process stdin until end of input', async () => {
        const result = await runNode(
            `
            import { readFileSync } from 'node:fs';
            import { WASIShim } from '@bytecodealliance/preview1-shim/node';
            const memory = new WebAssembly.Memory({ initial: 1 });
            const module = new WebAssembly.Module(readFileSync(${JSON.stringify(fixturePath('reactor'))}));
            const wasi = new WASIShim();
            wasi.initialize(new WebAssembly.Instance(module, { host: { memory } }));
            const view = new DataView(memory.buffer);
            for (;;) {
                view.setUint32(0, 64, true);
                view.setUint32(4, 5, true);
                if (wasi.wasiImport.fd_read(0, 0, 1, 8)) throw new Error('fd_read failed');
                const count = view.getUint32(8, true);
                if (!count) break;
                view.setUint32(4, count, true);
                if (wasi.wasiImport.fd_write(1, 0, 1, 12)) throw new Error('fd_write failed');
            }
        `,
            MESSAGE,
        );
        assert.strictEqual(result.stderr, '');
        assert.strictEqual(result.stdout, MESSAGE);
        assert.strictEqual(result.status, 0);
    });

    test.concurrent.skipIf(process.platform === 'win32')(
        'lookups stay below the directory descriptor',
        // Creating symlinks needs privileges on Windows.
        () =>
            withTmpDir(async (dir) => {
                const root = join(dir, 'root');
                const outside = join(dir, 'outside');
                await mkdir(join(root, 'sub'), { recursive: true });
                await mkdir(outside);
                await writeFile(join(outside, 'secret'), 'secret');
                await symlink(join(outside, 'secret'), join(root, 'absolute'));
                await symlink('../outside/secret', join(root, 'relative'));
                await symlink('sub/../../outside', join(root, 'nested'));

                const { abi, view, bytes } = await reactor(Native, {
                    sandbox: { preopens: { '/': root } },
                });
                const at = scratch(bytes, 64);
                for (const path of [
                    'absolute',
                    'relative',
                    'nested/secret',
                    '../outside/secret',
                    'sub/../../outside',
                ]) {
                    assert.strictEqual(abi.path_open(3, 1, ...at(path), 0, 2n, 0n, 0, 0), 76, path);
                }

                // A directory replaced by a symlink after its descriptor was opened is refused.
                assert.strictEqual(
                    abi.path_open(3, 0, ...at('sub'), 2, (1n << 13n) | (1n << 18n), 2n, 0, 0),
                    0,
                );
                const sub = view.getUint32(0, true);
                await rename(join(root, 'sub'), join(dir, 'moved'));
                await symlink(outside, join(root, 'sub'));
                assert.strictEqual(abi.path_filestat_get(sub, 0, ...at('secret'), 128), 76);
                assert.strictEqual(abi.path_open(sub, 0, ...at('secret'), 0, 2n, 0n, 0, 0), 76);
            }),
    );

    test.concurrent('files written by a guest are readable from the host and from readFile', () =>
        withTmpDir(async (dir) => {
            const { wasi, abi, view, bytes } = await reactor(Native, {
                sandbox: { preopens: { '/work': dir, '/mem': { file: 'x' } } },
            });
            const at = scratch(bytes, 64);
            const to = scratch(bytes, 96);
            // O_CREAT | O_TRUNC, with write, seek and stat rights.
            assert.strictEqual(
                abi.path_open(3, 0, ...at('out.txt'), 9, 64n | 4n | (1n << 21n), 0n, 0, 0),
                0,
            );
            const fd = view.getUint32(0, true);
            const [pointer, length] = scratch(bytes, 256)(MESSAGE);
            view.setUint32(0, pointer, true);
            view.setUint32(4, length, true);
            assert.strictEqual(abi.fd_write(fd, 0, 1, 8), 0);
            assert.strictEqual(abi.fd_close(fd), 0);
            assert.strictEqual(await readFile(join(dir, 'out.txt'), 'utf8'), MESSAGE);
            assert.strictEqual(
                new TextDecoder().decode(wasi.readFile('/work', 'out.txt')),
                MESSAGE,
            );

            // Links and renames cannot move entries between the host and memory.
            assert.strictEqual(abi.path_rename(4, ...at('file'), 3, ...to('moved')), 75);
            assert.strictEqual(abi.path_link(3, 0, ...at('out.txt'), 4, ...to('linked')), 75);
        }));
});
