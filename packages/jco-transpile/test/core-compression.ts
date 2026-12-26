import { gunzipSync } from 'node:zlib';

import { expect, test } from 'vitest';

import { parse } from '../src/wasm-tools.js';
import { loadTranspiledComponent } from './helpers.js';
import { transpileBytes } from './transpilation.js';

/** A component whose single core module answers a fixed call, small enough to stay inline unless disabled. */
const ANSWER_COMPONENT = `(component
    (core module $m (func (export "answer") (result i32) i32.const 42))
    (core instance $i (instantiate $m))
    (func (export "answer") (result u32) (canon lift (core func $i "answer"))))`;

test('core-compression-cutoff of 0 (the default) never compresses', async () => {
    const component = await parse(ANSWER_COMPONENT);
    const { files } = await transpileBytes(component, { name: 'example', base64Cutoff: 0 });
    const coreFiles = Object.keys(files).filter((name) => name.includes('.core'));
    expect(coreFiles).toHaveLength(1);
    expect(coreFiles[0].endsWith('.gz')).toBe(false);
});

test('a module at or above core-compression-cutoff is written gzip-compressed', async () => {
    const component = await parse(ANSWER_COMPONENT);
    const { files } = await transpileBytes(component, {
        name: 'example',
        base64Cutoff: 0,
        coreCompressionCutoff: 1,
    });
    const coreFiles = Object.keys(files).filter((name) => name.includes('.core'));
    expect(coreFiles).toHaveLength(1);
    expect(coreFiles[0].endsWith('.wasm.gz')).toBe(true);
    // The compressed bytes really are gzip, and really do decompress back to a valid module.
    const decompressed = gunzipSync(files[coreFiles[0]]);
    expect(Uint8Array.from(decompressed.subarray(0, 4))).toEqual(Uint8Array.from([0x00, 0x61, 0x73, 0x6d]));
});

test('a compressed core module loads and runs correctly (Node gunzipSync round trip)', async () => {
    const component = await parse(ANSWER_COMPONENT);
    const { instance, cleanup } = await loadTranspiledComponent(component, {
        base64Cutoff: 0,
        coreCompressionCutoff: 1,
    });
    try {
        expect((instance as { answer(): number }).answer()).toBe(42);
    } finally {
        await cleanup();
    }
});

test('core-compression-cutoff does not affect base64-inlined modules', async () => {
    const component = await parse(ANSWER_COMPONENT);
    // base64Cutoff left at its default (5000), well above this module's size,
    // so it inlines regardless of how low coreCompressionCutoff is set.
    const { files } = await transpileBytes(component, { name: 'example', coreCompressionCutoff: 1 });
    const coreFiles = Object.keys(files).filter((name) => name.includes('.core'));
    expect(coreFiles).toHaveLength(0);
});
