import { WASIShim as Default } from '@bytecodealliance/preview1-shim';
import { WASIShim } from '@bytecodealliance/preview1-shim/browser';
import { WASIShim as Native } from '@bytecodealliance/preview1-shim/node';
import { assert, expect, suite, test } from 'vitest';

import { COMMAND, MESSAGE, SHARED, guest, scratch } from './helpers.js';

suite('in-memory host', () => {
    test.concurrent('the default entry is the in-memory host on Node too', () => {
        assert.strictEqual(Default, WASIShim);
        assert.notStrictEqual(Default, Native);
    });

    test.concurrent('a command reads its mount after memory growth and returns proc_exit status', async () => {
        const chunks = [];
        const wasi = new WASIShim({
            sandbox: { preopens: { '/': { message: MESSAGE } } },
            stdout: (bytes) => chunks.push(bytes.slice()),
        });
        const instance = await WebAssembly.instantiate(COMMAND, wasi.getImportObject());
        assert.throws(() => wasi.initialize(instance));
        assert.strictEqual(wasi.start(instance), 17);
        assert.strictEqual(Buffer.concat(chunks).toString(), MESSAGE);
        assert.throws(() => wasi.start(instance));
    });

    test.concurrent('UTF-8 vectors use byte lengths and retain constructor values', async () => {
        const args = ['', '🦀'];
        const env = { NAME: 'λ' };
        const { abi, view, bytes } = await guest({ sandbox: { args, env } });
        args.push('later');
        env.NAME = '';
        assert.strictEqual(abi.args_sizes_get(0, 4), 0);
        assert.strictEqual(view.getUint32(0, true), 2);
        assert.strictEqual(view.getUint32(4, true), 6);
        assert.strictEqual(abi.args_get(0, 32), 0);
        assert.strictEqual(view.getUint32(4, true), 33);
        assert.deepEqual(bytes.slice(32, 38), new TextEncoder().encode('\0🦀\0'));
        assert.strictEqual(abi.environ_sizes_get(0, 4), 0);
        assert.strictEqual(view.getUint32(4, true), 8);
        assert.strictEqual(abi.environ_get(0, 48), 0);
        assert.deepEqual(bytes.slice(48, 56), new TextEncoder().encode('NAME=λ\0'));
        assert.strictEqual(abi.args_get(0, -1), 21);
    });

    test.concurrent('scatter/gather validates all vectors before calling the sink and survives callback growth', async () => {
        const chunks = [];
        const { abi, view, bytes, memory } = await guest({
            stdout(chunk) {
                chunks.push(chunk.slice());
                memory.grow(1);
            },
        });
        bytes.set([1, 2, 3, 4], 40);
        view.setUint32(0, 40, true);
        view.setUint32(4, 2, true);
        view.setUint32(8, 65535, true);
        view.setUint32(12, 2, true);
        assert.strictEqual(abi.fd_write(1, 0, 2, 16), 21);
        assert.strictEqual(chunks.length, 0);
        view.setUint32(8, 42, true);
        assert.strictEqual(abi.fd_write(1, 0, 2, 16), 0);
        assert.deepEqual([...Buffer.concat(chunks)], [1, 2, 3, 4]);
        assert.strictEqual(new DataView(memory.buffer).getUint32(16, true), 4);
    });

    test.concurrent('failed output pointers and inherited rights cannot modify a preopen', async () => {
        const { abi, bytes, view } = await guest({
            sandbox: { preopens: { '/': { '__proto__.txt': 'old' } } },
        });
        const name = new TextEncoder().encode('__proto__.txt');
        bytes.set(name, 64);
        assert.strictEqual(abi.path_open(3, 0, 64, name.length, 8, 2n, 0n, 0, -1), 21);
        assert.strictEqual(abi.path_filestat_get(3, 0, 64, name.length, 0), 0);
        assert.strictEqual(view.getBigUint64(32, true), 3n);
        assert.strictEqual(abi.fd_fdstat_set_rights(3, 1n << 13n, 2n), 0);
        assert.strictEqual(abi.path_open(3, 0, 64, name.length, 0, 64n, 0n, 0, 0), 76);
        assert.strictEqual(abi.path_open(3, 0, 64, name.length, 0, 2n, 0n, 0, 0), 0);
        assert.strictEqual(abi.fd_fdstat_set_rights(view.getUint32(0, true), 66n, 0n), 76);
    });

    test.concurrent('path resolution stays beneath the directory descriptor through symlinks and ..', async () => {
        const { abi, bytes } = await guest({
            sandbox: { preopens: { '/': { sub: {}, peer: 'file' } } },
        });
        const put = (text, offset) => scratch(bytes, offset)(text)[1];
        assert.strictEqual(abi.path_symlink(64, put('../peer', 64), 3, 80, put('sub/link', 80)), 0);
        assert.strictEqual(abi.path_filestat_get(3, 1, 80, 8, 0), 0);
        assert.strictEqual(abi.path_open(3, 0, 80, 3, 2, 1n << 18n, 0n, 0, 0), 0);
        assert.strictEqual(abi.path_filestat_get(4, 1, 84, 4, 0), 76);
        assert.strictEqual(abi.path_filestat_get(3, 0, 64, put('/peer', 64), 0), 76);
    });

    test.concurrent('a removed directory cannot gain entries through an open descriptor', async () => {
        const { abi, bytes, view } = await guest({ sandbox: { preopens: { '/': { dir: {} } } } });
        bytes.set(new TextEncoder().encode('dirnew'), 64);
        assert.strictEqual(
            abi.path_open(3, 0, 64, 3, 2, (1n << 13n) | (1n << 10n) | (1n << 9n), 64n, 0, 0),
            0,
        );
        const fd = view.getUint32(0, true);
        assert.strictEqual(abi.path_remove_directory(3, 64, 3), 0);
        assert.strictEqual(abi.path_open(fd, 0, 67, 3, 1, 64n, 0n, 0, 0), 44);
        assert.strictEqual(abi.path_create_directory(fd, 67, 3), 44);
    });

    test.concurrent('random_get handles shared memory and spans Web Crypto quota boundaries', async () => {
        const wasi = new WASIShim();
        const instance = await WebAssembly.instantiate(SHARED);
        wasi.initialize(instance);
        assert.strictEqual(wasi.wasiImport.random_get(0, 65537), 0);
        const bytes = new Uint8Array(instance.exports.memory.buffer);
        assert.ok(bytes.subarray(0, 65536).some(Boolean));
        assert.strictEqual(bytes[65537], 0);
    });

    test.concurrent('host can retrieve sparse output after guest descriptors close', async () => {
        const original = new Uint8Array([1, 2, 3]);
        const { wasi, abi, view, bytes } = await guest({
            sandbox: { preopens: { '/': { file: original } } },
        });
        bytes.set(new TextEncoder().encode('file'), 64);
        const seekWriteSize = 4n | 64n | (1n << 22n);
        assert.strictEqual(abi.path_open(3, 0, 64, 4, 0, seekWriteSize, 0n, 0, 0), 0);
        const fd = view.getUint32(0, true);
        assert.strictEqual(abi.fd_filestat_set_size(fd, 1n), 0);
        assert.strictEqual(abi.fd_seek(fd, 4n, 0, 8), 0);
        assert.strictEqual(abi.fd_tell(fd, 8), 0); // seek includes tell
        view.setUint32(0, 64, true);
        view.setUint32(4, 1, true);
        assert.strictEqual(abi.fd_write(fd, 0, 1, 8), 0);
        assert.strictEqual(abi.fd_close(fd), 0);
        assert.strictEqual(abi.fd_close(3), 0);
        const contents = wasi.readFile('/', 'file');
        assert.deepEqual([...contents], [1, 0, 0, 0, 102]);
        contents.fill(0);
        assert.strictEqual(wasi.readFile('/', 'file')[0], 1);
        assert.deepEqual([...original], [1, 2, 3]);
    });

    test.concurrent('readFile reports host errors with Node-style codes', () => {
        const wasi = new WASIShim({ sandbox: { preopens: { '/': { dir: {} } } } });
        expect(() => wasi.readFile('/', 'missing')).toThrow(
            expect.objectContaining({
                code: 'ENOENT',
                message: 'ENOENT: no such file or directory, readFile "/" "missing"',
            }),
        );
        expect(() => wasi.readFile('/', 'dir')).toThrow(
            expect.objectContaining({ code: 'EISDIR' }),
        );
        expect(() => wasi.readFile('/', '../escape')).toThrow(
            expect.objectContaining({ code: 'ENOTCAPABLE' }),
        );
        expect(() => wasi.readFile('/other', 'file')).toThrow(
            expect.objectContaining({ code: 'ENOENT' }),
        );
    });

    test.concurrent('poll reports userdata, available bytes, and per-subscription errors', async () => {
        const { abi, view } = await guest({ stdin: new Uint8Array(9) });
        view.setBigUint64(0, 0x10_0000_0001n, true);
        view.setUint8(8, 1);
        view.setUint32(16, 0, true);
        view.setBigUint64(48, 7n, true);
        view.setUint8(56, 2);
        view.setUint32(64, 999, true);
        assert.strictEqual(abi.poll_oneoff(0, 128, 2, 256), 0);
        assert.strictEqual(view.getUint32(256, true), 2);
        assert.strictEqual(view.getBigUint64(128, true), 0x10_0000_0001n);
        assert.strictEqual(view.getBigUint64(144, true), 9n);
        assert.strictEqual(view.getUint16(168, true), 8);
    });

    test.concurrent('a relative clock subscription completes', async () => {
        const { abi, view } = await guest();
        view.setBigUint64(0, 9n, true);
        view.setUint8(8, 0);
        view.setUint32(16, 2, true);
        view.setBigUint64(24, 1_000n, true);
        assert.strictEqual(abi.poll_oneoff(0, 64, 1, 128), 0);
        assert.strictEqual(view.getUint32(128, true), 1);
        assert.strictEqual(view.getBigUint64(64, true), 9n);
        assert.strictEqual(view.getUint16(72, true), 0);
    });
});
