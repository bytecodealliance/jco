import { join, resolve } from 'node:path';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';

import { fileURLToPath, pathToFileURL } from 'node:url';

import { suite, test, assert, expect } from 'vitest';
import { WASIShim } from '@bytecodealliance/preview2-shim/instantiation';

import { writeFiles } from '../src/index.js';
import { transpile, transpileBytes } from './transpilation.js';

import { getTmpDir, nodeExec, setupAsyncTest } from './helpers.js';
import { AsyncFunction, COMPONENT_FIXTURES_DIR, LOCAL_TEST_COMPONENTS_DIR } from './common.js';

suite('JSPI requirement diagnostics', () => {
    test.concurrent('names the boundary that needs JSPI', async () => {
        const { jspiRequirement } = await transpile(
            join(COMPONENT_FIXTURES_DIR, 'p3/general/async-borrowing-caller.wasm'),
            { name: 'async-borrowing-caller' },
        );
        assert.strictEqual(jspiRequirement, 'stream-cancel-read');
    });

    test.concurrent('reports nothing for bindings that do not need JSPI', async () => {
        const { jspiRequirement } = await transpile(join(COMPONENT_FIXTURES_DIR, 'runtime/numbers.component.wasm'), {
            name: 'numbers',
        });
        assert.isUndefined(jspiRequirement);
    });
});

suite('Host Import Async (JSPI)', () => {
    test('synchronous host imports work in direct ESM output', async () => {
        if (typeof WebAssembly?.Suspending !== 'function') {
            return;
        }

        const outDir = await getTmpDir();
        try {
            const { files } = await transpile(join(LOCAL_TEST_COMPONENTS_DIR, 'resource-drop-host-import.wasm'), {
                name: 'conditional-host-import',
                asyncMode: 'jspi',
                asyncImports: ['calculate', 'jco:test-components/tick#tick'],
                asyncExports: ['jco:test-components/dropped-resource#call-async'],
                map: { calculate: './host.js#calculate', 'jco:test-components/tick': './host.js#tick' },
            });
            // Observe task lifetime through the unminified runtime: initialization
            // must retire its auto-created task as well as its implicit thread.
            const source = Buffer.from(files['conditional-host-import.js']).toString();
            files['conditional-host-import.js'] = new TextEncoder().encode(`${source}
                export const liveTaskCount = () => [...ASYNC_TASKS_BY_COMPONENT_IDX.values()]
                    .reduce((count, tasks) => count + tasks.length, 0);
            `);
            await writeFiles(files, { baseDir: outDir });
            await writeFile(join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
            const modulesDir = join(outDir, 'node_modules', '@bytecodealliance');
            await mkdir(modulesDir, { recursive: true });
            await symlink(
                fileURLToPath(
                    new URL('../../../', import.meta.resolve('@bytecodealliance/preview2-shim/instantiation')),
                ),
                join(modulesDir, 'preview2-shim'),
                'dir',
            );
            await writeFile(
                join(outDir, 'host.js'),
                'export const calculate = () => 42n; export const tick = { tick: () => {} };',
            );
            const instance = await import(pathToFileURL(join(outDir, 'conditional-host-import.js')).href);
            await instance.$init;
            assert.strictEqual(instance.liveTaskCount(), 0, 'initialization tasks must exit');
            const api = instance['jco:test-components/dropped-resource'];
            assert.strictEqual(api.initialized(), 42n);
            assert.strictEqual(api.callSync(), 42n);
            assert.strictEqual(await api.callAsync(1), 42n);
            api.dropInGuest();
            new api.Thing()[Symbol.dispose]();
            assert.strictEqual(instance.liveTaskCount(), 0, 'completed calls must retire their tasks');
        } finally {
            await rm(outDir, { recursive: true, force: true });
        }
    });

    test.concurrent.each([false, true])(
        'host imports bypass JSPI when the caller cannot block (minify=%s)',
        async (minify) => {
            if (typeof WebAssembly?.Suspending !== 'function') {
                return;
            }

            const { esModule, cleanup } = await setupAsyncTest({
                asyncMode: 'jspi',
                component: {
                    path: join(LOCAL_TEST_COMPONENTS_DIR, 'resource-drop-host-import.wasm'),
                    skipInstantiation: true,
                },
                jco: {
                    transpile: {
                        extraArgs: {
                            minify,
                            asyncImports: ['calculate', 'jco:test-components/tick#tick'],
                            asyncExports: ['jco:test-components/dropped-resource#call-async'],
                        },
                    },
                },
            });

            try {
                let ticks = 0;
                let calculateAsync = false;
                let tickAsync = false;
                const imports = {
                    ...new WASIShim().getImportObject(),
                    calculate: {
                        default: (...args) => {
                            assert.deepEqual(args, [1, 2n, 3.5, 4.5]);
                            return calculateAsync ? Promise.resolve(42n) : 42n;
                        },
                    },
                    'jco:test-components/tick': {
                        tick: () => {
                            ticks++;
                            return tickAsync ? Promise.resolve() : undefined;
                        },
                    },
                };

                const instance = await esModule.instantiate(undefined, imports);
                const api = instance['jco:test-components/dropped-resource'];
                assert.strictEqual(api.initialized(), 42n);
                assert.strictEqual(api.callSync(), 42n);
                assert.strictEqual(await api.callAsync(1), 42n);
                calculateAsync = true;
                assert.strictEqual(await api.callAsync(1), 42n);

                api.dropInGuest();
                new api.Thing()[Symbol.dispose]();
                assert.strictEqual(ticks, 2);
                tickAsync = true;
                assert.throws(
                    () => new api.Thing()[Symbol.dispose](),
                    /cannot block a synchronous task before returning/,
                );
                assert.strictEqual(ticks, 3);

                // A promise returned during initialization must still trap, and must
                // not be left as an unhandled rejection.
                for (const calculate of [() => Promise.resolve(42n), () => Promise.reject(new Error('host failure'))]) {
                    await expect(
                        esModule.instantiate(undefined, { ...imports, calculate: { default: calculate } }),
                    ).rejects.toThrow('cannot block a synchronous task before returning');
                }
            } finally {
                await cleanup();
            }
        },
    );

    test('Transpile async', async () => {
        const tmpDir = await getTmpDir();
        const outDir = resolve(tmpDir, 'out-component-dir');
        const outFile = resolve(tmpDir, 'out-component-file');

        const modulesDir = resolve(tmpDir, 'node_modules', '@bytecodealliance');
        await mkdir(modulesDir, { recursive: true });
        await symlink(
            fileURLToPath(new URL('../packages/preview2-shim', import.meta.url)),
            resolve(modulesDir, 'preview2-shim'),
            'dir',
        );

        const name = 'flavorful';
        const { files } = await transpile(
            fileURLToPath(new URL(`./fixtures/components/runtime/${name}.component.wasm`, import.meta.url)),
            { noWasiShim: true, name, outDir },
        );
        const source = Buffer.from(files[`${outDir}/${name}.js`]).toString('utf8');
        assert.include(source, 'export { test');

        try {
            await rm(outDir, { recursive: true });
            await rm(outFile);
        } catch {}
    });

    test.concurrent('Transpile async (NodeJS, JSPI)', async () => {
        if (typeof WebAssembly?.Suspending !== 'function') {
            return;
        }
        const tmpDir = await getTmpDir();
        const outDir = resolve(tmpDir, 'out-component-dir');
        const outFile = resolve(tmpDir, 'out-component-file');

        const modulesDir = resolve(tmpDir, 'node_modules', '@bytecodealliance');
        await mkdir(modulesDir, { recursive: true });
        await symlink(
            fileURLToPath(new URL('../packages/preview2-shim', import.meta.url)),
            resolve(modulesDir, 'preview2-shim'),
            'dir',
        );

        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'async_call',
                path: resolve('test/fixtures/components/runtime/async_call.component.wasm'),
                imports: {
                    'something:test/test-interface': {
                        callAsync: async () => 'called async',
                        callSync: () => 'called sync',
                    },
                },
            },
            jco: {
                transpile: {
                    extraArgs: {
                        asyncImports: ['something:test/test-interface#call-async'],
                        asyncExports: ['run-async'],
                    },
                },
            },
        });

        assert.strictEqual(instance.runSync instanceof AsyncFunction, false, 'runSync() should be a sync function');
        assert.strictEqual(instance.runAsync instanceof AsyncFunction, true, 'runAsync() should be an async function');

        assert.strictEqual(instance.runSync(), 'called sync');
        assert.strictEqual(await instance.runAsync(), 'called async');

        await cleanup();

        try {
            await rm(outDir, { recursive: true });
            await rm(outFile);
        } catch {}
    });

    test.concurrent('Transpile async import and export (NodeJS, JSPI)', async () => {
        if (typeof WebAssembly?.Suspending !== 'function') {
            return;
        }

        const tmpDir = await getTmpDir();
        const outputDir = resolve(tmpDir, 'out-component-dir');
        const outFile = resolve(tmpDir, 'out-component-file');
        await mkdir(outputDir, { recursive: true });

        const modulesDir = resolve(tmpDir, 'node_modules', '@bytecodealliance');
        await mkdir(modulesDir, { recursive: true });
        await symlink(
            fileURLToPath(new URL('../packages/preview2-shim', import.meta.url)),
            resolve(modulesDir, 'preview2-shim'),
            'dir',
        );
        const testMessage = 'Hello from Async Function!';
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'async_call',
                outputDir,
                path: resolve('test/fixtures/components/runtime/simple-nested.component.wasm'),
                imports: {
                    'calvinrp:test-async-funcs/hello': {
                        helloWorld: async () => await Promise.resolve(testMessage),
                    },
                },
            },
            jco: {
                transpile: {
                    extraArgs: {
                        // minify: false,
                        asyncImports: ['calvinrp:test-async-funcs/hello#hello-world'],
                        asyncExports: ['hello-world'],
                    },
                },
            },
        });

        assert.strictEqual(
            instance.hello.helloWorld instanceof AsyncFunction,
            true,
            'helloWorld() should be an async function',
        );

        assert.strictEqual(await instance.hello.helloWorld(), testMessage);

        await cleanup();
        try {
            await rm(outputDir, { recursive: true });
            await rm(outFile);
        } catch {}
    });

    // Class constructors cannot be `async`, so an async resource constructor
    // must return a promise of the instance instead.
    test.concurrent('Transpile async resource constructor and static exports (NodeJS, JSPI)', async () => {
        if (typeof WebAssembly?.Suspending !== 'function') {
            return;
        }

        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'example_guest_export',
                path: resolve('test/fixtures/components/runtime/example_guest_export.wasm'),
            },
            jco: {
                transpile: {
                    extraArgs: {
                        asyncExports: [
                            'example:component/backend@0.1.0#[constructor]scalars',
                            'example:component/backend@0.1.0#[static]scalars.get-a',
                        ],
                    },
                },
            },
        });

        try {
            const { Scalars, scalarArg } = instance.backend;
            assert.strictEqual(Scalars.getA instanceof AsyncFunction, true, 'getA() should be an async function');
            assert.strictEqual(
                Scalars.prototype.getB instanceof AsyncFunction,
                false,
                'getB() should be a sync function',
            );

            const pending = new Scalars();
            assert.instanceOf(pending, Promise);
            const scalar = await pending;
            assert.instanceOf(scalar, Scalars);

            assert.strictEqual(await Scalars.getA(), 5);
            assert.strictEqual(scalar.getB(), 2);
            assert.strictEqual(scalarArg(scalar), 7);
        } finally {
            await cleanup();
        }
    });

    // Ensure async imports whose promises settle without ever yielding to
    // the macrotask queue must still resume the suspended guest,
    // on every call (not just the first).
    test.concurrent('Transpile async, import settles without macrotask yield, repeated calls (NodeJS, JSPI)', async () => {
        if (typeof WebAssembly?.Suspending !== 'function') {
            return;
        }
        const tmpDir = await getTmpDir();
        const outDir = resolve(tmpDir, 'out-component-dir');
        const outFile = resolve(tmpDir, 'out-component-file');

        const modulesDir = resolve(tmpDir, 'node_modules', '@bytecodealliance');
        await mkdir(modulesDir, { recursive: true });
        await symlink(
            fileURLToPath(new URL('../packages/preview2-shim', import.meta.url)),
            resolve(modulesDir, 'preview2-shim'),
            'dir',
        );

        let calls = 0;
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'async_call',
                path: resolve('test/fixtures/components/runtime/async_call.component.wasm'),
                imports: {
                    'something:test/test-interface': {
                        // NOTE: intentionally an already-settled promise with no
                        // intervening macrotask hop
                        callAsync: () => {
                            calls += 1;
                            return Promise.resolve(`called async ${calls}`);
                        },
                        callSync: () => 'called sync',
                    },
                },
            },
            jco: {
                transpile: {
                    extraArgs: {
                        asyncImports: ['something:test/test-interface#call-async'],
                        asyncExports: ['run-async'],
                    },
                },
            },
        });

        for (let i = 1; i <= 3; i++) {
            assert.strictEqual(await instance.runAsync(), `called async ${i}`);
        }

        await cleanup();

        try {
            await rm(outDir, { recursive: true });
            await rm(outFile);
        } catch {}
    });

    // A failing JSPI-suspended import must trap the guest and reject the
    // export, rather than leave the guest suspended forever.
    test.concurrent.each(['throw', 'reject', 'throwing then getter'])(
        'Transpile async, import fails with %s (NodeJS, JSPI)',
        async (failure) => {
            if (typeof WebAssembly?.Suspending !== 'function') {
                return;
            }
            const tmpDir = await getTmpDir();
            const modulesDir = resolve(tmpDir, 'node_modules', '@bytecodealliance');
            await mkdir(modulesDir, { recursive: true });
            await symlink(
                fileURLToPath(new URL('../packages/preview2-shim', import.meta.url)),
                resolve(modulesDir, 'preview2-shim'),
                'dir',
            );

            const inducedError = new Error('induced host rejection');
            const { instance, cleanup } = await setupAsyncTest({
                asyncMode: 'jspi',
                component: {
                    name: 'async_call',
                    path: resolve('test/fixtures/components/runtime/async_call.component.wasm'),
                    imports: {
                        'something:test/test-interface': {
                            callAsync: () => {
                                if (failure === 'reject') {
                                    return Promise.reject(inducedError);
                                }
                                if (failure === 'throwing then getter') {
                                    return {
                                        get then() {
                                            throw inducedError;
                                        },
                                    };
                                }
                                throw inducedError;
                            },
                            callSync: () => 'called sync',
                        },
                    },
                },
                jco: {
                    transpile: {
                        extraArgs: {
                            asyncImports: ['something:test/test-interface#call-async'],
                            asyncExports: ['run-async'],
                        },
                    },
                },
            });

            try {
                const exportCall = instance.runAsync();
                const timeout = new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('export call timed out')), 5_000),
                );
                await expect(Promise.race([exportCall, timeout])).rejects.toBe(inducedError);
            } finally {
                await cleanup();
            }
        },
    );

    // A resource destructor runs as a synchronous task, which cannot block: a JSPI
    // import called from it must return synchronously when the host does, and trap
    // only when the host returns a promise.
    test.concurrent('Transpile async, import called from resource destructor (NodeJS, JSPI)', async () => {
        if (typeof WebAssembly?.Suspending !== 'function') {
            return;
        }

        let ticks = 0;
        let hostIsAsync = false;
        const { instance, cleanup } = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                path: join(LOCAL_TEST_COMPONENTS_DIR, 'resource-drop-host-import.wasm'),
                imports: {
                    ...new WASIShim().getImportObject(),
                    calculate: { default: () => 42n },
                    'jco:test-components/tick': {
                        tick: () => {
                            ticks += 1;
                            if (hostIsAsync) {
                                return Promise.resolve();
                            }
                        },
                    },
                },
            },
            jco: {
                transpile: {
                    extraArgs: {
                        asyncImports: ['jco:test-components/tick#tick'],
                    },
                },
            },
        });

        try {
            const { Thing } = instance['jco:test-components/dropped-resource'];

            new Thing()[Symbol.dispose]();
            new Thing()[Symbol.dispose]();
            assert.strictEqual(ticks, 2);

            hostIsAsync = true;
            assert.throws(() => new Thing()[Symbol.dispose](), 'cannot block a synchronous task before returning');
            assert.strictEqual(ticks, 3);
        } finally {
            await cleanup();
        }
    });
});

suite('JSPI detection', () => {
    // A component that is not a synchronous import leaf (it nests a component), so its
    // bindings keep the JSPI wrappers of its realloc and post-return functions.
    const component = `(component
        (component $inner
            (core module $m
                (memory (export "mem") 1)
                (global $n (mut i32) (i32.const 0))
                (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 64)
                (func (export "len") (param i32 i32) (result i32) local.get 1)
                (func (export "count") (result i32) global.get $n)
                (func (export "post") (param i32) (global.set $n (i32.add (global.get $n) (i32.const 1)))))
            (core instance $i (instantiate $m))
            (func (export "len") (param "s" string) (result u32)
                (canon lift (core func $i "len") (memory (core memory $i "mem"))
                    (realloc (core func $i "realloc")) (post-return (core func $i "post"))))
            (func (export "count") (result u32) (canon lift (core func $i "count"))))
        (instance $c (instantiate $inner))
        (export "len" (func $c "len"))
        (export "count" (func $c "count")))`;

    test('initialization tests for JSPI once, and wraps functions only where it exists', async () => {
        const outDir = await getTmpDir();
        try {
            const { files } = await transpileBytes(new TextEncoder().encode(component), {
                name: 'jspi-detection',
                instantiation: 'async',
            });
            await writeFiles(files, { baseDir: outDir });
            await writeFile(join(outDir, 'package.json'), JSON.stringify({ type: 'module' }));
            const script = join(outDir, 'check.mjs');
            await writeFile(
                script,
                `
                import assert from 'node:assert/strict';
                import { instantiate } from './jspi-detection.js';

                // Without JSPI: count the reads of WebAssembly.promising during initialization.
                let reads = 0;
                Object.defineProperty(WebAssembly, 'promising', {
                    configurable: true,
                    get() {
                        reads += 1;
                        return undefined;
                    },
                });
                const plain = await instantiate(undefined, {});
                assert.equal(reads, 1, 'one test for JSPI per instantiation');
                assert.equal(plain.len('abc'), 3);
                assert.equal(plain.count(), 1, 'post-return ran');

                // With JSPI: every realloc and post-return function is wrapped, as before.
                const wrapped = [];
                Object.defineProperty(WebAssembly, 'promising', {
                    configurable: true,
                    writable: true,
                    value: (fn) => {
                        wrapped.push(fn);
                        return fn;
                    },
                });
                const jspi = await instantiate(undefined, {});
                assert.equal(wrapped.length, 2, 'realloc and post-return are wrapped');
                assert.equal(jspi.len('abcd'), 4);
                assert.equal(jspi.count(), 1, 'post-return ran');
                `,
            );
            await nodeExec(script);
        } finally {
            await rm(outDir, { recursive: true, force: true });
        }
    });
});
