import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assert, suite, test } from 'vitest';

import { parse } from '../../src/wasm-tools.js';
import { transpileBytes, writeFiles } from '../transpilation.js';

/** One more byte than the largest `list<u8>` a component can return */
const MODULE_SIZE = 2 ** 28;

const WAT = `(component
    (core module $m (func (export "run") (result i32) i32.const 42))
    (core instance $i (instantiate $m))
    (func (export "run") (result u32) (canon lift (core func $i "run"))))`;

/** Encode an unsigned LEB128 integer. */
function encodeLeb(value: number): number[] {
    const bytes = [];
    do {
        const low = value % 128;
        value = Math.floor(value / 128);
        bytes.push(value ? low | 0x80 : low);
    } while (value);
    return bytes;
}

/**
 * Decode an unsigned LEB128 integer.
 *
 * @returns The integer and the offset after it
 */
function decodeLeb(bytes: Uint8Array, offset: number): [number, number] {
    let value = 0;
    let scale = 1;
    let byte;
    do {
        byte = bytes[offset++]!;
        value += (byte & 0x7f) * scale;
        scale *= 128;
    } while (byte & 0x80);
    return [value, offset];
}

/**
 * Grow the first core module of a component to `size` bytes with a custom
 * section of zeros.
 *
 * @returns The grown component and the grown core module within it
 */
function growCoreModule(component: Uint8Array, size: number): { component: Uint8Array; module: Uint8Array } {
    // Find the first core module section after the preamble
    let sectionStart = 8;
    let moduleStart;
    let moduleSize;
    for (;;) {
        const id = component[sectionStart];
        [moduleSize, moduleStart] = decodeLeb(component, sectionStart + 1);
        if (id === 1) {
            break;
        }
        sectionStart = moduleStart + moduleSize;
    }
    const moduleEnd = moduleStart + moduleSize;

    // Size the payload so that the custom section, whose size field depends on
    // the payload's size, fills the module to `size` bytes
    const name = new TextEncoder().encode('pad');
    let payload = size - moduleSize;
    let header: number[] = [];
    for (let pass = 0; pass < 4; pass++) {
        header = [0, ...encodeLeb(1 + name.length + payload), name.length, ...name];
        payload = size - moduleSize - header.length;
    }

    const sectionHeader = [1, ...encodeLeb(size)];
    const grown = new Uint8Array(sectionStart + sectionHeader.length + size + (component.length - moduleEnd));
    let offset = 0;
    for (const part of [
        component.subarray(0, sectionStart),
        sectionHeader,
        component.subarray(moduleStart, moduleEnd),
        header,
    ]) {
        grown.set(part, offset);
        offset += part.length;
    }
    const moduleOffset = sectionStart + sectionHeader.length;
    // The payload is already zeroed
    grown.set(component.subarray(moduleEnd), moduleOffset + size);
    return { component: grown, module: grown.subarray(moduleOffset, moduleOffset + size) };
}

suite('jco issue 2642', () => {
    test('transpiles a core module of 2^28 bytes', async () => {
        const { component, module } = growCoreModule(await parse(WAT), MODULE_SIZE);
        const { files } = await transpileBytes(component, { name: 'large', instantiation: 'async' });

        const core = files['large.core.wasm'];
        assert.ok(core, 'the core module is emitted');
        assert.strictEqual(core.length, MODULE_SIZE);
        assert.ok(Buffer.from(core).equals(module), 'the core module is emitted unchanged');

        const runtime = fileURLToPath(new URL('../../../jco-cm-runtime/', import.meta.url));
        const dir = await mkdtemp(join(runtime, '.large-module-test-'));
        try {
            // The bindings compile the core module from memory, so leave it unwritten
            const sources = Object.fromEntries(Object.entries(files).filter(([name]) => !name.endsWith('.wasm')));
            await writeFiles(sources, { baseDir: dir });
            const bindings = await import(pathToFileURL(join(dir, 'large.js')).href);
            const instance = await bindings.instantiate(
                (name: string) => WebAssembly.compile(files[name] as BufferSource),
                {},
            );
            assert.strictEqual(instance.run(), 42);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
