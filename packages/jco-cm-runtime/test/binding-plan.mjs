import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareBindingPlan } from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));

// The plan of `examples/components/binding-plan/counter.wat`. jco-transpile's
// tests check that its plan decoder builds this plan from that component.
const reference = join(root, 'examples/components/binding-plan/counter.plan.json');

// The component's core modules, in the order the plan names them
const MODULES = {
    'module-0.wasm': `(module
        (global $count (mut i32) (i32.const 0))
        (func (export "increment") (result i32)
            (global.set $count (i32.add (global.get $count) (i32.const 1)))
            (global.get $count)))`,
    'module-1.wasm': `(module
        (import "state" "increment" (func $increment (result i32)))
        (func $start (drop (call $increment)))
        (start $start)
        (func (export "read") (result i32) (call $increment))
        (func (export "fail") (result i32) unreachable))`,
};

test('a binding plan runs calls, start functions and traps as the component model requires', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-binding-plan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const [name, wat] of Object.entries(MODULES)) {
        await writeFile(join(dir, name + '.wat'), wat);
        await exec('wasm-tools', ['parse', join(dir, name + '.wat'), '-o', join(dir, name)]);
    }
    const plan = JSON.parse(await readFile(reference, 'utf8'));
    const load = async (name) => WebAssembly.compile(await readFile(join(dir, name)));

    const requested = [];
    const instantiate = await prepareBindingPlan(plan, (name) => {
        requested.push(name);
        return load(name);
    });
    assert.deepEqual(requested, plan.modules);

    // Each instance has its own state; start functions have already run once
    const [first, second] = await Promise.all([instantiate(), instantiate()]);
    assert.equal(first.next(), 2);
    assert.equal(first.next(), 3);
    assert.equal(second.next(), 2);

    // A trap poisons the instance it happens in, and only that one
    assert.throws(first.fail, WebAssembly.RuntimeError);
    assert.throws(first.next, WebAssembly.RuntimeError);
    assert.equal(second.next(), 3);

    // Invalid plans and failed loads are rejected while preparing
    const invalid = structuredClone(plan);
    invalid.instances[1].args[0].instance = 1;
    await assert.rejects(prepareBindingPlan(invalid, load), /prior core instance/);
    await assert.rejects(prepareBindingPlan({ ...plan, version: 2 }, load), /version 2/);
    // Instances resolve to their exports, which a `then` member would make a thenable
    const thenable = structuredClone(plan);
    thenable.liftS32[0].name = 'then';
    await assert.rejects(prepareBindingPlan(thenable, load), /thenable/);
    await assert.rejects(
        prepareBindingPlan(plan, () => Promise.reject(new Error('compile failed'))),
        /compile failed/,
    );
});

test('an export that does not return an s32 traps, and poisons its instance', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-binding-plan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // A module out of step with the plan, which claims every export returns an s32
    const wat = join(dir, 'module.wat');
    await writeFile(
        wat,
        `(module
            (func $f (export "f") (result i32) i32.const 7)
            (elem declare func $f)
            (func (export "wide") (result i64) i64.const 1)
            (func (export "reference") (result funcref) ref.func $f))`,
    );
    await exec('wasm-tools', ['parse', wat, '-o', join(dir, 'module.wasm')]);
    const module = await WebAssembly.compile(await readFile(join(dir, 'module.wasm')));

    const lift = (name) => ({ name, source: { instance: 0, name } });
    const plan = {
        version: 1,
        modules: ['module.wasm'],
        instances: [{ module: 0, args: [] }],
        liftS32: [lift('f'), lift('wide'), lift('reference')],
    };
    const instantiate = await prepareBindingPlan(plan, () => module);

    for (const name of ['wide', 'reference']) {
        const instance = await instantiate();
        assert.equal(instance.f(), 7);
        assert.throws(
            instance[name],
            (error) => error instanceof WebAssembly.RuntimeError && /s32/.test(error.message),
        );
        // The guest's value never reaches the host, and the instance is poisoned
        assert.throws(instance.f, WebAssembly.RuntimeError);
    }
});
