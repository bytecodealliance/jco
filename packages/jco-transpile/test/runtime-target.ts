import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { nodeExec } from './helpers.js';
import { defaultRuntimeUrl, transpileBytes, writeFiles } from './transpilation.js';

const component = new TextEncoder().encode(`(component
    (core module $m (global $n (mut i32) (i32.const 0))
        (func (export "value") (result i32) i32.const -1)
        (func (export "count") (result i32) global.get $n)
        (func (export "post") (param i32) (global.set $n (i32.add (global.get $n) (i32.const 1)))))
    (core instance $i (instantiate $m))
    (func (export "value") (result u32) (canon lift (core func $i "value") (post-return (core func $i "post"))))
    (func (export "count") (result u32) (canon lift (core func $i "count"))))`);

test('current and baseline providers link independently and preserve export lifetimes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-runtime-target-'));
    try {
        // The baseline installation deliberately omits the new entry. ESM links every
        // static import, even when a component never calls the corresponding export.
        const baseline = join(dir, 'node_modules', 'baseline-runtime');
        await mkdir(baseline, { recursive: true });
        await symlink(defaultRuntimeUrl, join(baseline, 'dist'), 'junction');
        await writeFile(
            join(baseline, 'package.json'),
            JSON.stringify({
                exports: {
                    './runtime': './dist/runtime.js',
                    './intrinsics/sync-export': null,
                    './intrinsics/sync': null,
                    './intrinsics/sync-task': null,
                    './intrinsics/*': './dist/intrinsics/*.js',
                },
            }),
        );
        for (const target of ['current', 'compatible'] as const) {
            const { files } = await transpileBytes(component, {
                name: target,
                instantiation: 'async',
                cmRuntimeEsModule: target === 'current' ? defaultRuntimeUrl.href : 'baseline-runtime',
                cmRuntimeTarget: target,
                perfSyncFastPath: false,
            });
            const source = new TextDecoder().decode(files[target + '.js']);
            expect(source.includes('/intrinsics/sync-export')).toBe(target === 'current');
            await writeFiles(files, { baseDir: dir });
        }
        const script = join(dir, 'test.mjs');
        await writeFile(
            script,
            `
            import assert from 'node:assert/strict';
            import { instantiate as current } from './current.js';
            import { instantiate as compatible } from './compatible.js';
            const first = await current(undefined, {}), second = await compatible(undefined, {});
            assert.equal(first.value(), 0xffffffff);
            assert.equal(first.count(), 1);
            assert.equal(second.count(), 0);
            first._util.stop();
            assert.throws(() => first.value(), /stopped/);
            assert.equal(second.value(), 0xffffffff);
            assert.equal(second.count(), 1);`,
        );
        await nodeExec(script);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test.each([undefined, defaultRuntimeUrl.href])('callback progress without JSPI (%s)', async (cmRuntimeEsModule) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-callback-'));
    try {
        for (const [fixture, name] of [
            ['callback-two-yields', 'callback'],
            ['sync-lowered-async-callee', 'blocking'],
            ['context-callbacks', 'parked'],
        ]) {
            const bytes = await readFile(new URL(`./fixtures/components/p3/${fixture}.wat`, import.meta.url));
            const { files } = await transpileBytes(bytes, { name, instantiation: 'async', cmRuntimeEsModule });
            await writeFiles(files, { baseDir: dir });
        }
        const script = join(dir, 'check.mjs');
        await writeFile(
            script,
            `
            import assert from 'node:assert/strict';
            WebAssembly.Suspending = WebAssembly.promising = undefined;
            const { instantiate } = await import('./callback.js');
            const callback = await instantiate(undefined, {});
            assert.equal(await callback.run(), 2);
            const { instantiate: parked } = await import('./parked.js');
            const resumed = Promise.withResolvers();
            const entered = Promise.withResolvers();
            const peer = await parked(undefined, { pause: { default() { entered.resolve(); return resumed.promise; } } });
            const pending = peer.run(42);
            await entered.promise;
            resumed.resolve();
            assert.equal(await pending, 42);
            const { instantiate: blocking } = await import('./blocking.js');
            assert.throws(() => blocking(() => assert.fail('loaded a guest module'), {}), /JSPI is required for (thread-yield|component-.*start-call)/);
        `,
        );
        await nodeExec(script);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
