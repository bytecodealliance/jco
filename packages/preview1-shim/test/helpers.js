import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WASIShim } from '@bytecodealliance/preview1-shim/browser';
import { assert } from 'vitest';

export const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

/** UTF-8 text with multi-byte sequences, used as file contents and stdio. */
export const MESSAGE = 'héllo, 世界\n';

/** Path to a source-controlled wasm32 fixture. */
export function fixturePath(name) {
    return fileURLToPath(new URL(`./fixtures/${name}.wasm`, import.meta.url));
}

/** Compile a fixture once; instantiate it as often as needed with fresh state. */
async function compile(name) {
    return WebAssembly.compile(await readFile(fixturePath(name)));
}
export const [COMMAND, REACTOR, SHARED] = await Promise.all(
    ['command', 'reactor', 'shared'].map(compile),
);

/** Instantiate the reactor fixture against its own memory and bind a shim to it. */
export async function reactor(Shim = WASIShim, config = {}) {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const wasi = new Shim(config);
    wasi.initialize(await WebAssembly.instantiate(REACTOR, { host: { memory } }));
    return {
        wasi,
        abi: wasi.wasiImport,
        memory,
        view: new DataView(memory.buffer),
        bytes: new Uint8Array(memory.buffer),
    };
}

/** Bind an in-memory reactor and expose its ABI and linear memory to the test. */
export function guest(config = {}) {
    return reactor(WASIShim, config);
}

/** Write UTF-8 text to a fixed offset and return the pointer and length an import expects. */
export function scratch(bytes, offset) {
    return (text) => {
        const data = new TextEncoder().encode(text);
        bytes.set(data, offset);
        return [offset, data.length];
    };
}

/** Create or truncate `path` below `fd`, write `text`, and close it. */
export function writeGuestFile({ abi, view, bytes }, fd, path, text) {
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
    assert.strictEqual(abi.fd_write(file, 8, 1, 16), 0);
    return abi.fd_close(file);
}

/** Create a temporary directory, removed after `use` settles. */
export async function withTmpDir(use) {
    const dir = await mkdtemp(join(tmpdir(), 'jco-preview1-'));
    try {
        return await use(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/** Run a module script in a child Node process from the package root, so self-imports resolve. */
export function runNode(script, input = '') {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
            cwd: PACKAGE_DIR,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
        child.stdin.end(input);
    });
}
