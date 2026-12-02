import { WASIShim as Native } from '@bytecodealliance/preview1-shim/node';
import { afterEach, assert, suite, test, vi } from 'vitest';

import { guest } from './helpers.js';

// These tests replace the global `console.log`, so they run one at a time.
suite('default console output', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** Capture each line printed with `console.log`. */
    function captureLog() {
        const lines = [];
        vi.spyOn(console, 'log').mockImplementation((line) => lines.push(line));
        return lines;
    }

    test('joins split UTF-8 and flushes the last line on close', async () => {
        const lines = captureLog();
        const { abi, bytes, view } = await guest();
        bytes.set(new TextEncoder().encode('λ\ntail'), 64);
        for (const [pointer, length] of [
            [64, 1],
            [65, 6],
        ]) {
            view.setUint32(0, pointer, true);
            view.setUint32(4, length, true);
            assert.strictEqual(abi.fd_write(1, 0, 1, 12), 0);
        }
        assert.deepEqual(lines, ['λ']);
        assert.strictEqual(abi.fd_close(1), 0);
        assert.deepEqual(lines, ['λ', 'tail']);
    });

    test('reactors flush unterminated output on request', async () => {
        const lines = captureLog();
        const { wasi, abi, bytes, view } = await guest();
        bytes.set(new TextEncoder().encode('partial'), 64);
        view.setUint32(0, 64, true);
        view.setUint32(4, 7, true);
        assert.strictEqual(abi.fd_write(1, 0, 1, 12), 0);
        assert.deepEqual(lines, []);
        wasi.flush();
        assert.deepEqual(lines, ['partial']);
        assert.strictEqual(typeof new Native().flush, 'function');
    });
});
