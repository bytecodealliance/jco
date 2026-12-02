import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WASI as Default, InMemoryFilesystemAdapter } from '@bytecodealliance/preview1-shim';
import { KeyValueAdapter } from './fixtures/key-value-adapter.mjs';
import { WASI } from '@bytecodealliance/preview1-shim/browser';
import { WASI as Native } from '@bytecodealliance/preview1-shim/node';

/** Compile a source-controlled wasm32 fixture once, then instantiate it with fresh state. */
async function fixture(name) {
    return WebAssembly.compile(await readFile(new URL(`./fixtures/${name}.wasm`, import.meta.url)));
}
const [command, reactor, shared] = await Promise.all(['command', 'reactor', 'shared'].map(fixture));
const message = 'héllo, 世界\n';

/** Bind a reactor and expose its public ABI and fresh linear memory to the test. */
async function guest(options = {}) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const wasi = new WASI(options);
    const instance = await WebAssembly.instantiate(reactor, { host: { memory } });
    wasi.initialize(instance);
    return {
        wasi,
        abi: wasi.wasiImport,
        memory,
        view: new DataView(memory.buffer),
        bytes: new Uint8Array(memory.buffer),
    };
}

/** Run a module script in a child Node process from the package root, so self-imports resolve. */
function child(script, input) {
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        encoding: 'utf8',
        input,
    });
}

test('Node command reads a host preopen and writes to the process stdout', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-preview1-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'message'), message);
    const result = child(`
        import { readFileSync } from 'node:fs';
        import { WASI } from '@bytecodealliance/preview1-shim/node';
        const wasi = new WASI({ preopens: { '/': ${JSON.stringify(dir)} } });
        const module = new WebAssembly.Module(readFileSync(${JSON.stringify(fileURLToPath(new URL('./fixtures/command.wasm', import.meta.url)))}));
        process.exitCode = wasi.start(new WebAssembly.Instance(module, wasi.getImportObject()));
    `);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, message);
    assert.equal(result.status, 17);
});

test('Node host reads the process stdin until end of input', () => {
    const result = child(
        `
        import { readFileSync } from 'node:fs';
        import { WASI } from '@bytecodealliance/preview1-shim/node';
        const memory = new WebAssembly.Memory({ initial: 1 });
        const module = new WebAssembly.Module(readFileSync(${JSON.stringify(fileURLToPath(new URL('./fixtures/reactor.wasm', import.meta.url)))}));
        const wasi = new WASI();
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
        message,
    );
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, message);
    assert.equal(result.status, 0);
});

test('browser command reads its mount after memory growth and returns proc_exit status', async () => {
    const chunks = [];
    const wasi = new WASI({
        preopens: { '/': { message } },
        stdout: (bytes) => chunks.push(bytes.slice()),
    });
    const instance = await WebAssembly.instantiate(command, wasi.getImportObject());
    assert.throws(() => wasi.initialize(instance));
    assert.equal(wasi.start(instance), 17);
    assert.equal(Buffer.concat(chunks).toString(), message);
    assert.throws(() => wasi.start(instance));
});

for (const Runtime of [Native, WASI]) {
    test(`${Runtime === Native ? 'node' : 'browser'} reactor initializes once`, async () => {
        const memory = new WebAssembly.Memory({ initial: 1 });
        const instance = await WebAssembly.instantiate(reactor, { host: { memory } });
        const wasi = new Runtime();
        wasi.initialize(instance);
        assert.equal(new DataView(memory.buffer).getUint32(0, true), 1234);
        assert.throws(() => wasi.initialize(instance));
    });
}

test('UTF-8 vectors use byte lengths and retain constructor values', async () => {
    const args = ['', '🦀'];
    const env = { NAME: 'λ' };
    const { abi, view, bytes } = await guest({ args, env });
    args.push('later');
    env.NAME = '';
    assert.equal(abi.args_sizes_get(0, 4), 0);
    assert.equal(view.getUint32(0, true), 2);
    assert.equal(view.getUint32(4, true), 6);
    assert.equal(abi.args_get(0, 32), 0);
    assert.equal(view.getUint32(4, true), 33);
    assert.deepEqual(bytes.slice(32, 38), new TextEncoder().encode('\0🦀\0'));
    assert.equal(abi.environ_sizes_get(0, 4), 0);
    assert.equal(view.getUint32(4, true), 8);
    assert.equal(abi.environ_get(0, 48), 0);
    assert.deepEqual(bytes.slice(48, 56), new TextEncoder().encode('NAME=λ\0'));
    assert.equal(abi.args_get(0, -1), 21);
});

test('scatter/gather validates all vectors before calling the sink and survives callback growth', async () => {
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
    assert.equal(abi.fd_write(1, 0, 2, 16), 21);
    assert.equal(chunks.length, 0);
    view.setUint32(8, 42, true);
    assert.equal(abi.fd_write(1, 0, 2, 16), 0);
    assert.deepEqual([...Buffer.concat(chunks)], [1, 2, 3, 4]);
    assert.equal(new DataView(memory.buffer).getUint32(16, true), 4);
});

test('failed output pointers and inherited rights cannot modify a preopen', async () => {
    const { abi, bytes, view } = await guest({ preopens: { '/': { '__proto__.txt': 'old' } } });
    const name = new TextEncoder().encode('__proto__.txt');
    bytes.set(name, 64);
    assert.equal(abi.path_open(3, 0, 64, name.length, 8, 2n, 0n, 0, -1), 21);
    assert.equal(abi.path_filestat_get(3, 0, 64, name.length, 0), 0);
    assert.equal(view.getBigUint64(32, true), 3n);
    assert.equal(abi.fd_fdstat_set_rights(3, 1n << 13n, 2n), 0);
    assert.equal(abi.path_open(3, 0, 64, name.length, 0, 64n, 0n, 0, 0), 76);
    assert.equal(abi.path_open(3, 0, 64, name.length, 0, 2n, 0n, 0, 0), 0);
    assert.equal(abi.fd_fdstat_set_rights(view.getUint32(0, true), 66n, 0n), 76);
});

test('path resolution stays beneath the directory descriptor through symlinks and ..', async () => {
    const { abi, bytes } = await guest({ preopens: { '/': { sub: {}, peer: 'file' } } });
    const put = (text, offset) => {
        const data = new TextEncoder().encode(text);
        bytes.set(data, offset);
        return data.length;
    };
    assert.equal(abi.path_symlink(64, put('../peer', 64), 3, 80, put('sub/link', 80)), 0);
    assert.equal(abi.path_filestat_get(3, 1, 80, 8, 0), 0);
    assert.equal(abi.path_open(3, 0, 80, 3, 2, 1n << 18n, 0n, 0, 0), 0);
    assert.equal(abi.path_filestat_get(4, 1, 84, 4, 0), 76);
    assert.equal(abi.path_filestat_get(3, 0, 64, put('/peer', 64), 0), 76);
});

test('random_get handles shared memory and spans Web Crypto quota boundaries', async () => {
    const wasi = new WASI();
    const instance = await WebAssembly.instantiate(shared);
    wasi.initialize(instance);
    assert.equal(wasi.wasiImport.random_get(0, 65537), 0);
    const bytes = new Uint8Array(instance.exports.memory.buffer);
    assert.ok(bytes.subarray(0, 65536).some(Boolean));
    assert.equal(bytes[65537], 0);
});

test('host can retrieve sparse output after guest descriptors close', async () => {
    const original = new Uint8Array([1, 2, 3]);
    const { wasi, abi, view, bytes } = await guest({ preopens: { '/': { file: original } } });
    bytes.set(new TextEncoder().encode('file'), 64);
    const seekWriteSize = 4n | 64n | (1n << 22n);
    assert.equal(abi.path_open(3, 0, 64, 4, 0, seekWriteSize, 0n, 0, 0), 0);
    const fd = view.getUint32(0, true);
    assert.equal(abi.fd_filestat_set_size(fd, 1n), 0);
    assert.equal(abi.fd_seek(fd, 4n, 0, 8), 0);
    assert.equal(abi.fd_tell(fd, 8), 0); // seek includes tell
    view.setUint32(0, 64, true);
    view.setUint32(4, 1, true);
    assert.equal(abi.fd_write(fd, 0, 1, 8), 0);
    assert.equal(abi.fd_close(fd), 0);
    assert.equal(abi.fd_close(3), 0);
    const contents = wasi.readFile('/', 'file');
    assert.deepEqual([...contents], [1, 0, 0, 0, 102]);
    contents.fill(0);
    assert.equal(wasi.readFile('/', 'file')[0], 1);
    assert.deepEqual([...original], [1, 2, 3]);
});

test('poll reports userdata, available bytes, and per-subscription errors', async () => {
    const { abi, view } = await guest({ stdin: new Uint8Array(9) });
    view.setBigUint64(0, 0x10_0000_0001n, true);
    view.setUint8(8, 1);
    view.setUint32(16, 0, true);
    view.setBigUint64(48, 7n, true);
    view.setUint8(56, 2);
    view.setUint32(64, 999, true);
    assert.equal(abi.poll_oneoff(0, 128, 2, 256), 0);
    assert.equal(view.getUint32(256, true), 2);
    assert.equal(view.getBigUint64(128, true), 0x10_0000_0001n);
    assert.equal(view.getBigUint64(144, true), 9n);
    assert.equal(view.getUint16(168, true), 8);
});

test('browser console output joins split UTF-8 and flushes the last line on close', async (t) => {
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    const { abi, bytes, view } = await guest();
    bytes.set(new TextEncoder().encode('λ\ntail'), 64);
    for (const [pointer, length] of [
        [64, 1],
        [65, 6],
    ]) {
        view.setUint32(0, pointer, true);
        view.setUint32(4, length, true);
        assert.equal(abi.fd_write(1, 0, 1, 12), 0);
    }
    assert.deepEqual(lines, ['λ']);
    assert.equal(abi.fd_close(1), 0);
    assert.deepEqual(lines, ['λ', 'tail']);
});

test('reactors flush unterminated console output on request', async (t) => {
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    const { wasi, abi, bytes, view } = await guest();
    bytes.set(new TextEncoder().encode('partial'), 64);
    view.setUint32(0, 64, true);
    view.setUint32(4, 7, true);
    assert.equal(abi.fd_write(1, 0, 1, 12), 0);
    assert.deepEqual(lines, []);
    wasi.flush();
    assert.deepEqual(lines, ['partial']);
    assert.equal(typeof new Native().flush, 'function');
});

test('the default entry is the in-memory host on Node too', () => {
    assert.equal(Default, WASI);
    assert.notEqual(Default, Native);
});

test('a removed directory cannot gain entries through an open descriptor', async () => {
    const { abi, bytes, view } = await guest({ preopens: { '/': { dir: {} } } });
    bytes.set(new TextEncoder().encode('dirnew'), 64);
    assert.equal(
        abi.path_open(3, 0, 64, 3, 2, (1n << 13n) | (1n << 10n) | (1n << 9n), 64n, 0, 0),
        0,
    );
    const fd = view.getUint32(0, true);
    assert.equal(abi.path_remove_directory(3, 64, 3), 0);
    assert.equal(abi.path_open(fd, 0, 67, 3, 1, 64n, 0n, 0, 0), 44);
    assert.equal(abi.path_create_directory(fd, 67, 3), 44);
});

test('memory and host filesystems report the same path errors', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-preview1-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const encoder = new TextEncoder();
    const cases = [
        [
            'open new/ with O_CREAT',
            31,
            (abi, at) => abi.path_open(3, 0, ...at('new/'), 1, 2n, 0n, 0, 0),
        ],
        [
            'open d/ with O_CREAT',
            31,
            (abi, at) => abi.path_open(3, 0, ...at('d/'), 1, 2n, 0n, 0, 0),
        ],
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
    for (const [name, errno, call] of cases) {
        for (const Runtime of [WASI, Native]) {
            const root = await mkdtemp(join(dir, 'case-'));
            await writeFile(join(root, 'f'), 'x');
            await mkdir(join(root, 'd'));
            await mkdir(join(root, 'e'));
            const memory = new WebAssembly.Memory({ initial: 1 });
            const wasi = new Runtime({
                preopens: { '/': Runtime === WASI ? { f: 'x', d: {}, e: {} } : root },
            });
            wasi.initialize(await WebAssembly.instantiate(reactor, { host: { memory } }));
            const at = (text, offset = 64) => {
                const data = encoder.encode(text);
                new Uint8Array(memory.buffer).set(data, offset);
                return [offset, data.length];
            };
            assert.equal(
                call(wasi.wasiImport, at),
                errno,
                `${name} (${Runtime === WASI ? 'memory' : 'host'})`,
            );
        }
    }
});

test('readFile reports host errors with Node-style codes', async () => {
    const wasi = new WASI({ preopens: { '/': { dir: {} } } });
    assert.throws(() => wasi.readFile('/', 'missing'), {
        code: 'ENOENT',
        message: 'ENOENT: no such file or directory, readFile "/" "missing"',
    });
    assert.throws(() => wasi.readFile('/', 'dir'), { code: 'EISDIR' });
    assert.throws(() => wasi.readFile('/', '../escape'), { code: 'ENOTCAPABLE' });
    assert.throws(() => wasi.readFile('/other', 'file'), { code: 'ENOENT' });
});

test('CPU-time clocks are supported and bounded by elapsed time', async () => {
    for (const Runtime of [WASI, Native]) {
        const memory = new WebAssembly.Memory({ initial: 1 });
        const before = process.hrtime.bigint();
        const wasi = new Runtime();
        wasi.initialize(await WebAssembly.instantiate(reactor, { host: { memory } }));
        const view = new DataView(memory.buffer);
        for (const id of [2, 3]) {
            assert.equal(wasi.wasiImport.clock_res_get(id, 0), 0);
            assert.equal(wasi.wasiImport.clock_time_get(id, 0n, 8), 0);
            if (Runtime === WASI) {
                const first = view.getBigUint64(8, true);
                assert.equal(wasi.wasiImport.clock_time_get(id, 0n, 8), 0);
                assert.ok(view.getBigUint64(8, true) >= first);
                assert.ok(view.getBigUint64(8, true) <= process.hrtime.bigint() - before);
            }
        }
    }
    const { abi, view } = await guest();
    view.setBigUint64(0, 9n, true);
    view.setUint8(8, 0);
    view.setUint32(16, 2, true);
    view.setBigUint64(24, 1_000n, true);
    assert.equal(abi.poll_oneoff(0, 64, 1, 128), 0);
    assert.equal(view.getUint32(128, true), 1);
    assert.equal(view.getBigUint64(64, true), 9n);
    assert.equal(view.getUint16(72, true), 0);
});

test(
    'host lookups stay below the directory descriptor',
    { skip: process.platform === 'win32' && 'creating symlinks needs privileges on Windows' },
    async (t) => {
        const dir = await mkdtemp(join(tmpdir(), 'jco-preview1-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const root = join(dir, 'root');
        const outside = join(dir, 'outside');
        await mkdir(join(root, 'sub'), { recursive: true });
        await mkdir(outside);
        await writeFile(join(outside, 'secret'), 'secret');
        await symlink(join(outside, 'secret'), join(root, 'absolute'));
        await symlink('../outside/secret', join(root, 'relative'));
        await symlink('sub/../../outside', join(root, 'nested'));

        const memory = new WebAssembly.Memory({ initial: 1 });
        const wasi = new Native({ preopens: { '/': root } });
        wasi.initialize(await WebAssembly.instantiate(reactor, { host: { memory } }));
        const abi = wasi.wasiImport;
        const view = new DataView(memory.buffer);
        const at = (text) => {
            const data = new TextEncoder().encode(text);
            new Uint8Array(memory.buffer).set(data, 64);
            return [64, data.length];
        };
        for (const path of [
            'absolute',
            'relative',
            'nested/secret',
            '../outside/secret',
            'sub/../../outside',
        ]) {
            assert.equal(abi.path_open(3, 1, ...at(path), 0, 2n, 0n, 0, 0), 76, path);
        }

        // A directory replaced by a symlink after its descriptor was opened is refused.
        assert.equal(abi.path_open(3, 0, ...at('sub'), 2, (1n << 13n) | (1n << 18n), 2n, 0, 0), 0);
        const sub = view.getUint32(0, true);
        await rename(join(root, 'sub'), join(dir, 'moved'));
        await symlink(outside, join(root, 'sub'));
        assert.equal(abi.path_filestat_get(sub, 0, ...at('secret'), 128), 76);
        assert.equal(abi.path_open(sub, 0, ...at('secret'), 0, 2n, 0n, 0, 0), 76);
    },
);

test('host files written by a guest are readable from the host and from readFile', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-preview1-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const memory = new WebAssembly.Memory({ initial: 1 });
    const wasi = new Native({ preopens: { '/work': dir, '/mem': { file: 'x' } } });
    wasi.initialize(await WebAssembly.instantiate(reactor, { host: { memory } }));
    const abi = wasi.wasiImport;
    const view = new DataView(memory.buffer);
    const bytes = new Uint8Array(memory.buffer);
    const put = (text, offset) => {
        const data = new TextEncoder().encode(text);
        bytes.set(data, offset);
        return [offset, data.length];
    };
    // O_CREAT | O_TRUNC, with write, seek and stat rights.
    assert.equal(
        abi.path_open(3, 0, ...put('out.txt', 64), 9, 64n | 4n | (1n << 21n), 0n, 0, 0),
        0,
    );
    const fd = view.getUint32(0, true);
    put(message, 256);
    view.setUint32(0, 256, true);
    view.setUint32(4, new TextEncoder().encode(message).length, true);
    assert.equal(abi.fd_write(fd, 0, 1, 8), 0);
    assert.equal(abi.fd_close(fd), 0);
    assert.equal(await readFile(join(dir, 'out.txt'), 'utf8'), message);
    assert.equal(new TextDecoder().decode(wasi.readFile('/work', 'out.txt')), message);

    // Links and renames cannot move entries between the host and memory.
    assert.equal(abi.path_rename(4, ...put('file', 64), 3, ...put('moved', 96)), 75);
    assert.equal(abi.path_link(3, 0, ...put('out.txt', 64), 4, ...put('linked', 96)), 75);
});

/** Write bytes to a fixed scratch offset and return the pointer and length an import expects. */
function scratch(bytes, offset) {
    return (text) => {
        const data = new TextEncoder().encode(text);
        bytes.set(data, offset);
        return [offset, data.length];
    };
}

/** Create or truncate `path` below `fd`, write `text`, and close it. */
function writeGuestFile({ abi, view, bytes }, fd, path, text) {
    const at = scratch(bytes, 64);
    const errno = abi.path_open(fd, 0, ...at(path), 9, 64n | (1n << 21n), 0n, 0, 0);
    if (errno) {
        return errno;
    }
    const file = view.getUint32(0, true);
    const data = new TextEncoder().encode(text);
    bytes.set(data, 256);
    view.setUint32(8, 256, true);
    view.setUint32(12, data.length, true);
    assert.equal(abi.fd_write(file, 8, 1, 16), 0);
    return abi.fd_close(file);
}

test('a custom adapter backs preopens with application storage', async () => {
    const adapter = new KeyValueAdapter();
    const store = adapter.create('notes', { 'a.txt': 'alpha' });
    const runtime = await guest({
        preopens: { '/mem': {} },
        filesystem: { adapter, preopens: { '/kv': 'notes' } },
    });
    const { abi, wasi, bytes } = runtime;
    const at = scratch(bytes, 64);
    const to = scratch(bytes, 128);

    assert.equal(new TextDecoder().decode(wasi.readFile('/kv', 'a.txt')), 'alpha');
    assert.equal(writeGuestFile(runtime, 4, 'b.txt', 'beta'), 0);
    assert.equal(new TextDecoder().decode(store.files.get('b.txt')), 'beta');
    assert.equal(abi.path_rename(4, ...at('b.txt'), 4, ...to('c.txt')), 0);
    assert.deepEqual([...store.files.keys()], ['a.txt', 'c.txt']);
    assert.equal(abi.path_unlink_file(4, ...at('a.txt')), 0);
    assert.deepEqual([...store.files.keys()], ['c.txt']);

    // The adapter's own errors reach the guest, and the shim's checks apply before it is called.
    assert.equal(abi.path_create_directory(4, ...at('d')), 63);
    assert.equal(abi.path_rename(4, ...at('c.txt'), 3, ...to('c.txt')), 75);
    assert.equal(abi.path_open(4, 0, ...at('../a.txt'), 0, 2n, 0n, 0, 0), 76);
    assert.equal(abi.path_open(4, 0, ...at('missing'), 0, 2n, 0n, 0, 0), 44);
});

test('the in-memory adapter shares a mounted tree between WASI objects', async () => {
    let changes = 0;
    const adapter = new InMemoryFilesystemAdapter({ onChange: () => changes++ });
    const tree = { 'in.txt': 'input' };
    const first = await guest({ filesystem: { adapter, preopens: { '/data': tree } } });
    assert.equal(writeGuestFile(first, 3, 'out.txt', 'from the first guest'), 0);
    assert.ok(changes > 0);

    const second = new Default({ filesystem: { adapter, preopens: { '/shared': tree } } });
    assert.equal(
        new TextDecoder().decode(second.readFile('/shared', 'out.txt')),
        'from the first guest',
    );
    // The tree object itself is a template and is not modified.
    assert.deepEqual(Object.keys(tree), ['in.txt']);
    // Each `preopens` option still gets its own copy.
    assert.throws(() => new Default({ preopens: { '/d': tree } }).readFile('/d', 'out.txt'), {
        code: 'ENOENT',
    });
});

test('a mount name may not appear in both preopens and filesystem', () => {
    const adapter = new InMemoryFilesystemAdapter();
    assert.throws(
        () =>
            new Default({
                preopens: { '/a': {} },
                filesystem: { adapter, preopens: { '/a': {} } },
            }),
        { name: 'TypeError', message: /configured twice/ },
    );
});
