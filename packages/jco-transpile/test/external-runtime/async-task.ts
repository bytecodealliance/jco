import { execFile } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { assert, expect, test } from 'vitest';
import { parse } from '../../src/wasm-tools.js';
import { getTmpDir } from '../helpers.js';
import { hasJspi } from '../common.js';
import { defaultRuntimeUrl, transpile, transpileBytes, writeFiles } from '../transpilation.js';
import { writeRuntimeProvider, writeRuntimeProviderWithout } from './helpers.js';

const fixture = fileURLToPath(new URL('../fixtures/components/p3/context-resource-drop.wat', import.meta.url));
const taskUrl = new URL('intrinsics/async-task.js', defaultRuntimeUrl).href;
const execAsync = promisify(execFile);

test.concurrent.for([false, true])(
    'symmetric entry preserves its caller and provider context (jspi=%s)',
    async (jspi, ctx) => {
        if (jspi && !hasJspi) {
            ctx.skip();
        }

        const dir = await getTmpDir();
        try {
            await writeRuntimeProvider(
                dir,
                'async-task',
                `import * as defaults from ${JSON.stringify(taskUrl)};
export * from ${JSON.stringify(taskUrl)};
export const calls = [];
export function symmetricSyncGuestCallEnter(context, ...args) {
 if (this !== undefined) throw new Error('lost symmetric entry receiver');
 if (context.registers.current?.componentIdx !== args[0]) throw new Error('lost caller component');
 if (args[1] !== 0 || !Number.isInteger(args[2])) throw new Error('invalid callee operands');
 calls.push(args.slice());
 return defaults.symmetricSyncGuestCallEnter(context, ...args);
}`,
            );
            const { files } = await transpile(
                fileURLToPath(new URL('../fixtures/components/p3/context-fused.wat', import.meta.url)),
                {
                    name: 'receiver',
                    instantiation: 'sync',
                    asyncMode: jspi ? 'jspi' : undefined,
                    asyncImports: jspi ? ['pause'] : [],
                    asyncExports: jspi ? ['run'] : [],
                    cmRuntimeEsModule: './provider/',
                },
            );
            await writeFiles(files, { baseDir: dir });
            const bindings = await import(pathToFileURL(join(dir, 'receiver.js')).href);
            const instance = await bindings.instantiate((name: string) => new WebAssembly.Module(files[name]), {
                pause: { default: jspi ? async () => Promise.resolve() : () => {} },
            });
            const provider = await import(pathToFileURL(join(dir, 'provider/intrinsics/async-task.js')).href);
            for (let call = 1; call <= 2; call++) {
                const result = instance.run();
                assert.strictEqual(jspi ? await result : result, 42);
                assert.strictEqual(instance.postCount(), call);
            }
            assert.lengthOf(provider.calls, 2);
            for (const [caller, , callee] of provider.calls) {
                assert.notStrictEqual(caller, callee);
            }
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    },
);

function providerSource() {
    return `import * as defaults from ${JSON.stringify(taskUrl)};
export * from ${JSON.stringify(taskUrl)};
export const calls = [], classes = [], subclasses = [], maps = [], ids = [], components = [], contexts = [], initialIDs = [];
export const futureValues = [];
export function initializeTasksByComponent() { const owner = defaults.initializeTasksByComponent(); maps.push(owner); return owner; }
export function initializeCurrentTaskIds() { const owner = defaults.initializeCurrentTaskIds(); ids.push(owner); return owner; }
export function initializeCurrentComponentIdxs() { const owner = defaults.initializeCurrentComponentIdxs(); components.push(owner); return owner; }
export function initializeAsyncSubtaskClass(context) {
 if (this !== undefined || Object.keys(context).sort().join() !== 'RuntimeError,disposeSymbol,lookup,memories') throw new Error('invalid subtask class capabilities');
 const constructor = defaults.initializeAsyncSubtaskClass(context); subclasses.push(constructor); return constructor;
}
export function initializeAsyncTaskClass(context) {
 if (this !== undefined || Object.keys(context).sort().join() !== 'AsyncSubtask,FutureValue,RuntimeError,Waitable,clearing,determinism,events,lookup,postReturn,registers,scopeCounter,scopeTasks,storeTrap,traps') throw new Error('invalid task class capabilities');
 if (!subclasses.includes(context.AsyncSubtask) || !maps.includes(context.clearing.tasks) || !ids.includes(context.clearing.taskIds) || !components.includes(context.clearing.componentIdxs)) throw new Error('detached task owners');
 contexts.push(context);
 futureValues.push(context.FutureValue);
 const constructor = defaults.initializeAsyncTaskClass(context);
 initialIDs.push(constructor._ID); classes.push(constructor); return constructor;
}
function checkLookup(context) {
 if (!maps.includes(context.tasks) || !contexts.some(selected => selected.registers === context.registers)) throw new Error('detached task lookup');
}
export function createNewCurrentImplicitThread(context, options) {
 if (this !== undefined || Object.keys(context).sort().join() !== 'AsyncTask,AsyncThread,componentIdxs,taskIds,tasks' || !classes.includes(context.AsyncTask)) throw new Error('invalid task creation');
 calls.push('create'); return defaults.createNewCurrentImplicitThread(context, options);
}
export function clearCurrentThread(context, ...args) {
 if (this !== undefined || Object.keys(context).sort().join() !== 'checkIdle,componentIdxs,taskIds,tasks') throw new Error('invalid task clearing');
 calls.push('clear'); return defaults.clearCurrentThread(context, ...args);
}
export function contextGet(context, options) {
 if (this !== null || Object.keys(context).sort().join() !== 'lookup,registers') throw new Error('lost context.get receiver/capabilities');
 if (!contexts.some(selected => selected.lookup === context.lookup && selected.registers === context.registers)) throw new Error('detached thread lookup'); calls.push('get'); return defaults.contextGet(context, options);
}
export function contextSet(context, options, value) {
 if (this !== null || Object.keys(context).sort().join() !== 'lookup,registers') throw new Error('lost context.set receiver/capabilities');
 if (!contexts.some(selected => selected.lookup === context.lookup && selected.registers === context.registers)) throw new Error('detached thread lookup'); calls.push('set'); return defaults.contextSet(context, options, value);
}
// A provider chooses how core modules reach its context operations.
export function contextSlotAccessor(context, options, operation) {
 if (this !== undefined || Object.keys(context).sort().join() !== 'lookup,registers') throw new Error('lost context accessor receiver/capabilities');
 return operation === 'get' ? contextGet.bind(null, context, options) : contextSet.bind(null, context, options);
}
// Defaults compose their own state-based dependency; a sibling override must
// not implicitly intercept context.get/set or resource destructor operations.
export function getCurrentTask() { throw new Error('unexpected sibling lookup override'); }
`;
}

for (const instantiation of ['sync', 'async', undefined] as const) {
    test.concurrent.each([false, true])(
        `named task provider (${instantiation ?? 'direct'}, minify=%s)`,
        async (minify) => {
            const dir = await getTmpDir();
            try {
                await writeRuntimeProvider(dir, 'async-task', providerSource());
                const { files } = await transpile(fixture, {
                    name: 'tasks',
                    callTracking: true,
                    instantiation,
                    minify,
                    cmRuntimeEsModule: './provider/',
                });
                const source = new TextDecoder().decode(files['tasks.js']);
                if (!minify) {
                    for (const omitted of [
                        'class AsyncTask',
                        'class AsyncSubtask',
                        'class FutureValue',
                        'function createNewCurrentImplicitThread(',
                        'function getCurrentTask(',
                        'getTask: (componentIdx, taskID) =>',
                        'createTask: args =>',
                    ]) {
                        assert.notInclude(source, omitted);
                    }
                    assert.notInclude(source, 'value => value instanceof FutureValue');
                    assert.include(source, 'const FutureValue = _jcoInitializeFutureValueClass(symbolDispose);');
                    assert.include(source, 'scopeCounter: _jcoResourceScopeCounterContext');
                }
                await writeFiles(files, { baseDir: dir });
                const bindings = await import(pathToFileURL(join(dir, 'tasks.js')).href);
                const provider = await import(pathToFileURL(join(dir, 'provider/intrinsics/async-task.js')).href);
                const instantiate = () =>
                    bindings.instantiate((name: string) => new WebAssembly.Module(files[name]), {});
                const instances = instantiation ? [await instantiate(), await instantiate()] : [bindings];
                assert.lengthOf(provider.classes, instances.length);
                assert.lengthOf(provider.subclasses, instances.length);
                assert.deepEqual(
                    provider.initialIDs,
                    instances.map(() => 0n),
                );
                assert.lengthOf(provider.futureValues, instances.length);
                for (const FutureValue of provider.futureValues) {
                    assert.isFunction(FutureValue);
                }
                for (const [index, instance] of instances.entries()) {
                    const context = provider.contexts[index];
                    const initialScopes = [...context.scopeTasks.keys()];
                    context.scopeCounter.value = 100;
                    for (let round = 1; round <= 3; round++) {
                        const call = instance._util.calls.start(instance.run);
                        assert.deepEqual(await call.finished, { status: 'completed' });
                        assert.notProperty(provider.classes[index].prototype, 'getTaskGroup');
                        assert.strictEqual(instance.drops(), round);
                        assert.isAbove(context.scopeCounter.value, 100);
                        assert.deepEqual([...context.scopeTasks.keys()], initialScopes);
                        assert.strictEqual(provider.ids[index].length, 0);
                        assert.strictEqual(provider.components[index].length, 0);
                        assert.strictEqual([...provider.maps[index].values()].flat().length, 0);
                    }
                }
                assert.includeMembers(provider.calls, ['create', 'get', 'set']);
                if (instances.length === 2) {
                    assert.notStrictEqual(provider.classes[0], provider.classes[1]);
                    assert.notStrictEqual(provider.futureValues[0], provider.futureValues[1]);
                    assert.notStrictEqual(provider.subclasses[0], provider.subclasses[1]);
                    assert.notStrictEqual(provider.maps[0], provider.maps[1]);
                }
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        },
    );
}

test.concurrent.each([
    'initializeAsyncTaskClass',
    'initializeAsyncSubtaskClass',
    'initializeTasksByComponent',
    'contextSlotAccessor',
])('native ESM rejects a missing task export: %s', async (missing) => {
    const dir = await getTmpDir();
    try {
        await writeRuntimeProviderWithout(dir, 'async-task', missing);
        const { files } = await transpile(fixture, {
            name: 'missing',
            instantiation: 'sync',
            cmRuntimeEsModule: './provider/',
        });
        await writeFiles(files, { baseDir: dir });
        await expect(execAsync(process.execPath, [join(dir, 'missing.js')])).rejects.toThrow(missing);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test.concurrent('initialization imports retire their task with named owners', async () => {
    // The probe names bindings that only unlinked bindings are sure to keep.
    const dir = await getTmpDir();
    try {
        const component = `(component
 (import "host" (instance $host (export "echo" (func (param "value" u32) (result u32)))))
 (core func $echo (canon lower (func $host "echo")))
 (core module $m
  (import "" "echo" (func $echo (param i32) (result i32)))
  (func (export "echo") (param i32) (result i32) (call $echo (local.get 0))))
 (core instance $m (instantiate $m (with "" (instance (export "echo" (func $echo))))))
 (func (export "echo") (param "value" u32) (result u32) (canon lift (core func $m "echo")))
)`;
        const { files } = await transpileBytes(await parse(component), {
            name: 'init',
            map: { host: './host.js' },
            cmRuntimeEsModule: defaultRuntimeUrl.href,
            // The probe drives the lowering that creates a task for every call
            perfSyncFastPath: false,
        });
        files['init.js'] = new TextEncoder().encode(
            new TextDecoder().decode(files['init.js']) +
                `
export function testInitialization() {
 INSTANCE_FLAGS.set(99, { value: 1 });
 const result = _lowerImportBackwardsCompat(_jcoTaskCompatImportContext, {
  componentIdx: 99, isAsync: false, funcTypeIsAsync: false, getMemoryFn: () => undefined,
  importFn(value) {
   ASYNC_TASKS_BY_COMPONENT_IDX.get(99).at(-1).task.currentSubtask().onResolve(value);
   return value;
  }
 }, 23);
 if (ASYNC_TASKS_BY_COMPONENT_IDX.get(99).length !== 0) throw new Error('initialization task was not retired');
 return result;
}
`,
        );
        await writeFile(join(dir, 'package.json'), '{"type":"module"}');
        await writeFile(join(dir, 'host.js'), 'export const echo = value => value;\n');
        await writeFiles(files, { baseDir: dir });
        const bindings = await import(pathToFileURL(join(dir, 'init.js')).href);
        assert.strictEqual(bindings.testInitialization(), 23);
        assert.strictEqual(bindings.echo(42), 42);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
