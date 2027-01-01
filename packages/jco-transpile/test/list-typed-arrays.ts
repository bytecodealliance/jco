import { Buffer } from 'node:buffer';

import { assert, describe, test } from 'vitest';

import { parse } from '../src/wasm-tools.js';
import { transpileBytes } from './transpilation.js';

/** Echoes lists of numbers, which are lowered into a bump allocation and lifted from it again. */
const COMPONENT = `(component
  (import "words" (func $words (result (list u32))))
  (core module $libc
    (memory (export "memory") 1)
    (global $next (mut i32) (i32.const 1024))
    (func (export "realloc") (param i32 i32 i32 i32) (result i32)
      (local $ptr i32)
      (local.set $ptr
        (i32.and
          (i32.add (global.get $next) (i32.sub (local.get 2) (i32.const 1)))
          (i32.sub (i32.const 0) (local.get 2))))
      (global.set $next (i32.add (local.get $ptr) (local.get 3)))
      (local.get $ptr)))
  (core module $m
    (import "libc" "memory" (memory 1))
    (import "host" "words" (func $words (param i32)))
    (func (export "echo") (param i32 i32) (result i32)
      (i32.store (i32.const 16) (local.get 0))
      (i32.store (i32.const 20) (local.get 1))
      (i32.const 16))
    (func (export "imported-words") (result i32)
      (call $words (i32.const 16))
      (i32.const 16)))
  (core instance $libc (instantiate $libc))
  (alias core export $libc "memory" (core memory $memory))
  (alias core export $libc "realloc" (core func $realloc))
  (core func $words-lowered (canon lower (func $words) (memory $memory) (realloc $realloc)))
  (core instance $i (instantiate $m
    (with "libc" (instance $libc))
    (with "host" (instance (export "words" (func $words-lowered))))))
  (func (export "echo-bytes") (param "xs" (list u8)) (result (list u8))
    (canon lift (core func $i "echo") (memory $memory) (realloc $realloc)))
  (func (export "echo-words") (param "xs" (list u32)) (result (list u32))
    (canon lift (core func $i "echo") (memory $memory) (realloc $realloc)))
  (func (export "echo-longs") (param "xs" (list u64)) (result (list u64))
    (canon lift (core func $i "echo") (memory $memory) (realloc $realloc)))
  (func (export "imported-words") (result (list u32))
    (canon lift (core func $i "imported-words") (memory $memory))))`;

interface Guest {
    echoBytes(xs: unknown): Uint8Array;
    echoWords(xs: unknown): Uint32Array;
    echoLongs(xs: unknown): BigUint64Array;
    importedWords(): Uint32Array;
}

/** A buffer whose every byte is set, for views that cover only a part of it. */
function filledBuffer(): ArrayBuffer {
    const buffer = new ArrayBuffer(64);
    new Uint8Array(buffer).fill(0xaa);
    return buffer;
}

describe.concurrent('lowering lists of numbers', () => {
    /** Compiles one of the core modules that the transpiled component names. */
    type Load = (name: string) => Promise<WebAssembly.Module>;

    /** The `instantiate` export of the transpiled component. */
    type Instantiate = (load: Load, imports: { words: { default: () => unknown } }) => Promise<Guest>;

    let transpiled: Promise<{ instantiate: Instantiate; load: Load }>;

    async function transpile() {
        const { files } = await transpileBytes(await parse(COMPONENT), {
            name: 'lists',
            instantiation: 'async',
            base64Cutoff: 0,
        });
        const { instantiate } = await import(
            `data:text/javascript;base64,${Buffer.from(files['lists.js']).toString('base64')}`
        );
        return { instantiate, load: (name: string) => WebAssembly.compile(new Uint8Array(files[name])) };
    }

    async function guest(words: () => unknown = () => []): Promise<Guest> {
        const { instantiate, load } = await (transpiled ??= transpile());
        return instantiate(load, { words: { default: words } });
    }

    test('copies a typed array of the matching kind', async () => {
        const { echoWords, echoLongs } = await guest();
        assert.deepEqual([...echoWords(new Uint32Array([1, 2, 0xffffffff]))], [1, 2, 0xffffffff]);
        assert.deepEqual([...echoWords(new Uint32Array())], []);
        assert.deepEqual([...echoLongs(new BigUint64Array([1n, 2n ** 64n - 1n]))], [1n, 2n ** 64n - 1n]);

        const words = new Uint32Array(filledBuffer(), 8, 2);
        words.set([3, 4]);
        assert.deepEqual([...echoWords(words)], [3, 4]);
    });

    test('lowers an array element by element', async () => {
        const { echoWords, echoBytes } = await guest();
        assert.deepEqual([...echoWords([1, 2, 3])], [1, 2, 3]);
        assert.deepEqual([...echoBytes([1, 2, 255])], [1, 2, 255]);
        assert.throws(() => echoWords([1, -1]), TypeError);
        assert.throws(() => echoBytes([256]), TypeError);
    });

    test('lowers the elements of a typed array of a narrower kind', async () => {
        const { echoWords } = await guest();
        const bytes = new Uint8Array(filledBuffer(), 4, 4);
        bytes.set([1, 2, 3, 4]);
        assert.deepEqual([...echoWords(bytes)], [1, 2, 3, 4]);
        assert.deepEqual([...echoWords(new Uint8Array([5, 6]))], [5, 6]);
        assert.deepEqual([...echoWords(new Uint16Array([7, 0xffff]))], [7, 0xffff]);
    });

    test('lowers the elements of a Buffer that shares its memory', async () => {
        const { echoWords } = await guest();
        // (a small `Buffer` is a view of a pool that other buffers are allocated from)
        const buffers = Array.from({ length: 8 }, (_, i) => Buffer.from([i, 2, 3, 4]));
        for (const [i, buffer] of buffers.entries()) {
            assert.deepEqual([...echoWords(buffer)], [i, 2, 3, 4]);
        }
    });

    test('lowers the elements of a typed array of a wider kind', async () => {
        const { echoWords, echoLongs } = await guest();
        assert.deepEqual([...echoWords(new Float64Array([1, 2]))], [1, 2]);
        assert.throws(() => echoWords(new Float64Array([1.5])), TypeError);
        assert.throws(() => echoWords(new Float64Array([2 ** 32])), TypeError);
        assert.throws(() => echoWords(new BigUint64Array([1n])), TypeError);
        assert.throws(() => echoLongs(new Uint32Array([1])), TypeError);
    });

    test('writes as many elements as the length of the list', async () => {
        const { echoWords } = await guest();
        class Repeating extends Array<number> {
            *[Symbol.iterator]() {
                for (let i = 0; i < this.length * 4; i++) {
                    yield 7;
                }
            }
        }
        assert.deepEqual([...echoWords(Repeating.from([1, 2]))], [1, 2]);
    });

    test('rejects a value that is not a list of numbers', async () => {
        const { echoWords, echoBytes } = await guest();
        for (const value of [
            undefined,
            null,
            4,
            'abcd',
            { length: 2 },
            new ArrayBuffer(8),
            new DataView(new ArrayBuffer(8)),
        ]) {
            assert.throws(() => echoWords(value), TypeError);
        }
        for (const value of [undefined, null, 4, 'abcd', { length: 2 }, { byteLength: 2 }]) {
            assert.throws(() => echoBytes(value), TypeError);
        }
    });

    test('takes the bytes of a view or of a buffer for a list of bytes', async () => {
        const { echoBytes } = await guest();
        assert.deepEqual([...echoBytes(new Uint8Array([1, 2, 3]))], [1, 2, 3]);
        assert.deepEqual([...echoBytes(Buffer.from([4, 5, 6]))], [4, 5, 6]);
        assert.deepEqual([...echoBytes(new Uint8Array([7, 8]).buffer)], [7, 8]);

        const bytes = new Uint8Array(filledBuffer(), 4, 4);
        bytes.set([1, 2, 3, 4]);
        assert.deepEqual([...echoBytes(bytes)], [1, 2, 3, 4]);
        assert.deepEqual([...echoBytes(new Uint16Array(bytes.buffer, 4, 2))], [1, 2, 3, 4]);
        assert.deepEqual([...echoBytes(new DataView(bytes.buffer, 5, 2))], [2, 3]);
    });

    test('lowers the result of an import the same way', async () => {
        const bytes = new Uint8Array(filledBuffer(), 4, 4);
        bytes.set([1, 2, 3, 4]);
        for (const [result, expected] of [
            [bytes, [1, 2, 3, 4]],
            [Buffer.from([5, 6]), [5, 6]],
            [new Float64Array([7]), [7]],
            [new Uint32Array([8, 9]), [8, 9]],
            [[10], [10]],
        ] as const) {
            const { importedWords } = await guest(() => result);
            assert.deepEqual([...importedWords()], expected);
        }
        const { importedWords } = await guest(() => new ArrayBuffer(8));
        assert.throws(() => importedWords(), TypeError);
    });
});
