import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { prepareBindingPlan } from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const runtime = new URL('../dist/', import.meta.url).href;
const fixture = join(root, 'examples/components/binding-plan/counter.wat');

/** Run a native bindgen example against the same checkout as the runtime package. */
const runExample = (example, ...args) =>
    exec(
        'cargo',
        [
            'run',
            '--quiet',
            '--locked',
            '-p',
            'js-component-bindgen',
            '--features',
            'external-runtime',
            '--example',
            example,
            '--',
            ...args,
        ],
        { cwd: root },
    );

test('a validated binding plan agrees with generated bindings on calls, start order and trap isolation', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-binding-plan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const component = join(dir, 'counter.wasm');
    await exec('wasm-tools', ['parse', fixture, '-o', component]);
    await runExample('binding_plan', component, dir);
    const plan = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'));

    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await runExample('transpile', component, dir, '--instantiation', '--no-nodejs-compat', '--runtime=' + runtime);
    const generated = await import(pathToFileURL(join(dir, 'counter.js')).href);
    const load = async (name) => WebAssembly.compile(await readFile(join(dir, name)));

    const requested = [];
    const instantiate = await prepareBindingPlan(plan, (name) => {
        requested.push(name);
        return load(name);
    });
    for (const create of [instantiate, () => generated.instantiate(load, {})]) {
        const [first, second] = await Promise.all([create(), create()]);
        assert.equal(first.next(), 2);
        assert.equal(first.next(), 3);
        assert.equal(second.next(), 2);
        assert.throws(first.fail, WebAssembly.RuntimeError);
        assert.throws(first.next, WebAssembly.RuntimeError);
        assert.equal(second.next(), 3);
    }
    assert.deepEqual(requested, plan.modules);

    const invalid = structuredClone(plan);
    invalid.instances[1].args[0].instance = 1;
    await assert.rejects(prepareBindingPlan(invalid, load), /prior core instance/);
    await assert.rejects(prepareBindingPlan({ ...plan, version: 2 }, load), /version 2/);
    await assert.rejects(
        prepareBindingPlan(plan, () => Promise.reject(new Error('compile failed'))),
        /compile failed/,
    );

    const unsupported = join(dir, 'unsupported.wat');
    await writeFile(unsupported, '(component (import "host" (func)))');
    await assert.rejects(runExample('binding_plan', unsupported, dir), /component imports are unsupported/);
});
