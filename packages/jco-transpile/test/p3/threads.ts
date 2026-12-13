import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

import { assert, suite, test } from 'vitest';

import { transpileBytes } from '../transpilation.js';
import { parse } from '../../src/wasm-tools.js';

import { P3_COMPONENT_FIXTURES_DIR } from '../common.js';
import { setupAsyncTest } from '../helpers.js';

/** Transpiles a hand-written component and returns its generated JS. */
async function transpiledSource(fixture: string, name: string): Promise<string> {
    const component = await parse(await readFile(join(P3_COMPONENT_FIXTURES_DIR, fixture), 'utf8'));
    const { files } = await transpileBytes(component, { name, asyncMode: 'jspi', minify: false });
    const decoder = new TextDecoder();
    return Object.entries(files)
        .filter(([fileName]) => fileName.endsWith('.js'))
        .map(([, source]) => (typeof source === 'string' ? source : decoder.decode(source)))
        .join('\n');
}

// Regression tests for the cooperative threading built-ins (`thread.*`) and
// the per-thread bookkeeping behind them.
suite.skipIf(typeof WebAssembly.Suspending !== 'function')('Threads (WASI P3)', () => {
    test.concurrent.each([undefined, 'jspi'])(
        'thread.yield keeps sync lifts synchronous (mode %s)',
        async (asyncMode) => {
            const { instance, cleanup } = await setupAsyncTest({
                asyncMode,
                component: {
                    name: 'thread-yield-sync',
                    path: join(P3_COMPONENT_FIXTURES_DIR, 'thread-yield-sync.wat'),
                },
            });
            try {
                const first = instance.fill(2, false);
                const second = instance.fill(3, false);
                assert.deepEqual(first, Uint8Array.of(2));
                assert.deepEqual(second, Uint8Array.of(3));
                assert.deepEqual(instance.fill(4, true), Uint8Array.of(4));
            } finally {
                await cleanup();
            }
        },
    );

    test.concurrent('a sync lift can yield to a worker in the same instance', async () => {
        const { instance, cleanup } = await setupAsyncTest({
            component: {
                name: 'thread-yield-worker',
                path: join(P3_COMPONENT_FIXTURES_DIR, 'thread-yield-worker.wat'),
            },
        });
        try {
            assert.strictEqual(await instance.run(), 42);
        } finally {
            await cleanup();
        }
    });

    test.concurrent('JSPI calls sharing a sync return area wait through post-return', async () => {
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'thread-yield-selected',
                path: join(P3_COMPONENT_FIXTURES_DIR, 'thread-yield-sync.wat'),
            },
            jco: { transpile: { extraArgs: { asyncExports: ['fill', 'other'] } } },
        });
        try {
            const first = instance.fill(2, false);
            const second = instance.fill(3, false);
            const third = instance.other(4, true);
            assert.instanceOf(first, Promise);
            assert.notStrictEqual(first, second);
            assert.throws(() => instance.sync(5, false), /return area/);
            assert.deepEqual(await Promise.all([first, second, third]), [
                Uint8Array.of(2),
                Uint8Array.of(3),
                Uint8Array.of(4),
            ]);
            assert.deepEqual(instance.sync(5, false), Uint8Array.of(5));

            // An argument conversion failure must release the next caller.
            const [failed, next] = await Promise.allSettled([instance.fill(Symbol(), false), instance.other(6, false)]);
            assert.strictEqual(failed.status, 'rejected');
            assert.deepEqual(next, { status: 'fulfilled', value: Uint8Array.of(6) });
        } finally {
            await cleanup();
        }
    });

    test.concurrent('a stackful export that keeps yielding after task.return delivers its result', async () => {
        let released = false;
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'thread-yield-after-return',
                path: join(P3_COMPONENT_FIXTURES_DIR, 'thread-yield-after-return.wat'),
                imports: {
                    check: { default: () => released },
                    done: { default: () => finish() },
                },
            },
        });
        try {
            // The result arrives at `task.return`, while the task is still
            // looping on `thread.yield` (the host has not released it yet).
            assert.strictEqual(await instance.run(), 42);
            released = true;
            // The yielding thread keeps being scheduled until it observes the release.
            await finished;
        } finally {
            await cleanup();
        }
    });

    test.concurrent('a yielding stackful export can be called again once it finished', async () => {
        const released = true;
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'thread-yield-after-return-twice',
                path: join(P3_COMPONENT_FIXTURES_DIR, 'thread-yield-after-return.wat'),
                imports: {
                    check: { default: () => released },
                    done: { default: () => {} },
                },
            },
        });
        try {
            assert.strictEqual(await instance.run(), 42);
            assert.strictEqual(await instance.run(), 42);
        } finally {
            await cleanup();
        }
    });

    test.concurrent('an export re-enters Wasm under the thread it was created with', async () => {
        // Argument lowering may suspend (realloc) and let another task of the
        // same component run, which can overwrite and then clear the component's
        // ambient thread register. The reinstall before entering Wasm must
        // therefore use the thread id the export's task entered with, never
        // re-read the register.
        const source = await transpiledSource('stackful-lift.wat', 'thread-reinstall');
        assert.notInclude(source, '_getGlobalCurrentThreadMeta(task.componentIdx()).threadID');
        assert.match(
            source,
            /(?:const|let) \{\s*task\s*\} = createNewCurrentImplicitThread\((?:_jcoTaskCreateContext, )?\{|const task = _startExportTask\(_jcoExportTaskContext, _jcoExportTask\d+\);/,
        );
        assert.match(source, /(?:const|let) threadID = task\.defaultThread\(\)\.id\(\);/);
        assert.match(
            source,
            /_withGlobalCurrentThreadMeta\((?:CURRENT_TASK_META, )?\{\s*taskID: task\.id\(\),\s*threadID,\s*componentIdx: task\.componentIdx\(\),\s*fn: \(\) => /,
        );
    });

    test.concurrent('thread built-ins that take an index trap on unknown indices', async () => {
        // (the wast fixture `thread-handle-traps.wast` covers the traps themselves
        // and `cooperative-threading.ts` a spawned thread's; this checks that the
        // trampolines record a trap against the instance)
        const source = await transpiledSource('cooperative-threading/raw-trap.wat', 'thread-guards');
        assert.match(source, /_guardTrap\((?:_jcoComponentRecordTrapContext, )?\d+, threadNewIndirect\.bind\(/);
        assert.match(source, /_guardTrap\((?:_jcoComponentRecordTrapContext, )?\d+, threadResumeLater\.bind\(/);
    });
});
