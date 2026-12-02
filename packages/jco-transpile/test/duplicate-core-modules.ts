import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';

import { parse } from '../src/wasm-tools.js';
import { transpileBytes, writeFiles } from './transpilation.js';

// The counter module is embedded twice, around a different module, as a composition
// embeds a component it instantiates more than once. It has no names, so that no name
// section tells the copies apart.
const COUNTER = `(global (mut i32) (i32.const 0))
        (func (export "bump") (result i32)
            (global.set 0 (i32.add (global.get 0) (i32.const 1)))
            (global.get 0))`;
const WAT = `(component
    (core module ${COUNTER})
    (core module (func (export "answer") (result i32) i32.const 42))
    (core module ${COUNTER})
    (core instance $first (instantiate 0))
    (core instance $answer (instantiate 1))
    (core instance $second (instantiate 2))
    (func (export "bump-first") (result u32) (canon lift (core func $first "bump")))
    (func (export "answer") (result u32) (canon lift (core func $answer "answer")))
    (func (export "bump-second") (result u32) (canon lift (core func $second "bump"))))`;

test.each([
    ['ES module', undefined],
    ['instantiation', 'async'],
] as const)('%s output emits and compiles a repeated core module once', async (_name, instantiation) => {
    const runtime = fileURLToPath(new URL('../../jco-cm-runtime/', import.meta.url));
    const dir = await mkdtemp(join(runtime, '.duplicate-modules-test-'));
    try {
        const { files } = await transpileBytes(await parse(WAT), {
            name: 'duplicates',
            base64Cutoff: 0,
            ...(instantiation ? { instantiation } : {}),
        });
        const modules = Object.keys(files)
            .filter((name) => /\.core\d*\.wasm$/.test(name))
            .sort();
        expect(modules).toEqual(['duplicates.core.wasm', 'duplicates.core2.wasm']);
        expect(files['duplicates.core.wasm']).not.toEqual(files['duplicates.core2.wasm']);

        await writeFiles(files, { baseDir: dir });
        const module = await import(pathToFileURL(join(dir, 'duplicates.js')).href);
        const compiled: string[] = [];
        const guest = instantiation
            ? await module.instantiate(async (name: string) => {
                  compiled.push(name);
                  return WebAssembly.compile(files[name] as BufferSource);
              }, {})
            : module;
        if (instantiation) {
            expect(compiled.sort()).toEqual(modules);
        }

        // Instances of one compiled module keep their own state
        expect(guest.bumpFirst()).toBe(1);
        expect(guest.bumpFirst()).toBe(2);
        expect(guest.bumpSecond()).toBe(1);
        expect(guest.answer()).toBe(42);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
