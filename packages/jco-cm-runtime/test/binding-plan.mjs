import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
    prepareBindingPlan,
    prepareStreamingBindingPlan,
} from '@bytecodealliance/jco-cm-runtime/experimental/binding-plan';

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

test('streamed WIT decoder validates before execution and hands cores to native compilation before EOF', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'jco-streaming-plan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await exec('cargo', ['xtask', 'build', 'binding-plan-decoder', dir], { cwd: root });
    const scope = join(dir, 'node_modules/@bytecodealliance');
    await mkdir(scope, { recursive: true });
    await symlink(join(root, 'packages/jco-cm-runtime'), join(scope, 'jco-cm-runtime'), 'junction');
    const { bindingPlan } = await import(pathToFileURL(join(dir, 'binding-plan-decoder.js')));
    const createDecoder = () => new bindingPlan.Decoder();
    const component = join(dir, 'counter.wasm');
    await exec('wasm-tools', ['parse', fixture, '-o', component]);
    await runExample('binding_plan', component, dir);
    const bytes = await readFile(component);
    const session = createDecoder();
    const ranges = [];
    for (const byte of bytes) {
        ranges.push(...session.push(Uint8Array.of(byte)));
    }
    assert.deepEqual(session.finish(), JSON.parse(await readFile(join(dir, 'plan.json'))));
    assert.throws(() => session.finish());
    session[Symbol.dispose]();
    for (const { name, offset, length } of ranges) {
        assert.deepEqual(bytes.subarray(Number(offset), Number(offset) + length), await readFile(join(dir, name)));
    }

    const firstCore = Promise.withResolvers();
    let controller;
    const stream = new ReadableStream({
        start(source) {
            controller = source;
        },
    });
    const prepare = prepareStreamingBindingPlan(stream, createDecoder, {
        compileStreaming(response) {
            const module = WebAssembly.compileStreaming(response);
            module.then(firstCore.resolve, firstCore.reject);
            return module;
        },
    });

    const split = Number(ranges[0].offset) + ranges[0].length;
    controller.enqueue(bytes.subarray(0, split));
    const deadline = setTimeout(() => firstCore.reject(new Error('first core did not compile before EOF')), 10000);
    try {
        await firstCore.promise;
    } finally {
        clearTimeout(deadline);
    }
    controller.enqueue(bytes.subarray(split));
    controller.close();
    const factory = await prepare;
    const counter = await factory();
    assert.equal(counter.next(), 2);
    assert.throws(counter.fail, WebAssembly.RuntimeError);
    assert.throws(counter.next, WebAssembly.RuntimeError);
    assert.equal((await factory()).next(), 2);

    const asStream = (data) => new Response(data);
    await assert.rejects(prepareStreamingBindingPlan(asStream(Buffer.concat([bytes, Buffer.of(255)])), createDecoder));
    await assert.rejects(prepareStreamingBindingPlan(asStream(bytes.subarray(0, split - 1)), createDecoder));
    const badCode = Buffer.from(bytes);
    const opcode = badCode.indexOf(Buffer.of(0x23, 0, 0x41, 1, 0x6a));
    assert.ok(opcode >= 0);
    badCode[opcode + 4] = 0x7c; // i64.add with i32 operands
    const invalid = createDecoder();
    assert.throws(() => invalid.push(badCode));
    assert.throws(() => invalid.finish());
    invalid[Symbol.dispose]();

    for (const mode of ['compiler', 'abort']) {
        const reason = new Error(mode);
        const signal = new AbortController();
        const started = Promise.withResolvers();
        let cancelled;
        const stalled = new ReadableStream({
            start(input) {
                input.enqueue(bytes.subarray(0, Number(ranges[0].offset) + 1));
            },
            cancel(error) {
                cancelled = error;
            },
        });
        const result = prepareStreamingBindingPlan(stalled, createDecoder, {
            signal: signal.signal,
            compileStreaming(response) {
                started.resolve();
                return mode === 'compiler' ? Promise.reject(reason) : WebAssembly.compileStreaming(response);
            },
        });
        await started.promise;
        if (mode === 'abort') {
            signal.abort(reason);
        }
        await assert.rejects(result, (error) => error === reason);
        assert.equal(cancelled, reason);
        assert.equal(stalled.locked, false);
    }
});
