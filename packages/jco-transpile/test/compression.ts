import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { gunzipSync } from 'node:zlib';

import { expect, suite, test } from 'vitest';

import { parse } from '../src/wasm-tools.js';
import { loadTranspiledComponent } from './helpers.js';
import { transpileBytes } from './transpilation.js';

/** A component whose single core module answers a fixed call, small enough to stay inline unless disabled. */
const ANSWER_COMPONENT = `(component
    (core module $m (func (export "answer") (result i32) i32.const 42))
    (core instance $i (instantiate $m))
    (func (export "answer") (result u32) (canon lift (core func $i "answer"))))`;

const zstdSupported = typeof (zlib as { zstdDecompressSync?: unknown }).zstdDecompressSync === 'function';
const zstdCompressSync = (zlib as unknown as { zstdCompressSync(bytes: Uint8Array): Uint8Array }).zstdCompressSync;

suite('core module compression', () => {
    test.concurrent('core-compression-cutoff of 0 (the default) never compresses', async () => {
        const component = await parse(ANSWER_COMPONENT);
        const { files } = await transpileBytes(component, { name: 'example', base64Cutoff: 0 });
        const coreFiles = Object.keys(files).filter((name) => name.includes('.core'));
        expect(coreFiles).toHaveLength(1);
        expect(coreFiles[0].endsWith('.gz')).toBe(false);
    });

    test.concurrent('a module at or above core-compression-cutoff is written gzip-compressed', async () => {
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

    test.concurrent('a compressed core module loads and runs correctly (Node gunzipSync round trip)', async () => {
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

    test.concurrent('core-compression-cutoff does not affect base64-inlined modules', async () => {
        const component = await parse(ANSWER_COMPONENT);
        // base64Cutoff left at its default (5000), well above this module's size,
        // so it inlines regardless of how low coreCompressionCutoff is set.
        const { files } = await transpileBytes(component, { name: 'example', coreCompressionCutoff: 1 });
        const coreFiles = Object.keys(files).filter((name) => name.includes('.core'));
        expect(coreFiles).toHaveLength(0);
    });

    /**
     * Transpile the answer component with compression, replace the contents of its compressed
     * core module, and import the result.
     *
     * @param replace - maps the original compressed bytes to the bytes to write in their place
     * @returns the result of importing the generated component, and a function that removes its files
     */
    async function importWithReplacedModule(replace: (compressed: Uint8Array, original: Uint8Array) => Uint8Array) {
        const component = await parse(ANSWER_COMPONENT);
        const { files } = await transpileBytes(component, {
            name: 'component',
            base64Cutoff: 0,
            coreCompressionCutoff: 1,
        });
        const dir = await mkdtemp(join(tmpdir(), 'jco-core-compression-'));
        for (const [name, bytes] of Object.entries(files)) {
            const path = join(dir, name);
            await mkdir(dirname(path), { recursive: true });
            const isCompressed = name.endsWith('.wasm.gz');
            await writeFile(path, isCompressed ? replace(bytes, gunzipSync(bytes)) : bytes);
        }
        await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
        return {
            load: () => import(pathToFileURL(join(dir, 'component.js')).href),
            cleanup: () => rm(dir, { recursive: true, force: true }),
        };
    }

    test.concurrent('a core module that is not compressed loads unchanged', async () => {
        const { load, cleanup } = await importWithReplacedModule((_compressed, original) => original);
        try {
            expect((await load()).answer()).toBe(42);
        } finally {
            await cleanup();
        }
    });

    test.concurrent.runIf(zstdSupported)(
        'a zstd-compressed core module loads where the runtime supports zstd',
        async () => {
            const { load, cleanup } = await importWithReplacedModule((_compressed, original) =>
                zstdCompressSync(original),
            );
            try {
                expect((await load()).answer()).toBe(42);
            } finally {
                await cleanup();
            }
        },
    );

    test.concurrent.skipIf(zstdSupported)(
        'a zstd-compressed core module fails with an unsupported-format error otherwise',
        async () => {
            const zstdMagic = Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]);
            const { load, cleanup } = await importWithReplacedModule(() => zstdMagic);
            try {
                await expect(load()).rejects.toThrow(/zstd-compressed, which this runtime does not support/);
            } finally {
                await cleanup();
            }
        },
    );
});
