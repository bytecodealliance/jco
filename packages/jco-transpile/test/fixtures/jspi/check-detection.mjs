import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [modulePath] = process.argv.slice(2);
const moduleUrl = pathToFileURL(modulePath);
const { instantiate } = await import(moduleUrl.href);

/** Load a core module for either instantiation mode. */
const load = (name) => new WebAssembly.Module(readFileSync(new URL(name, moduleUrl)));

// Count how often initialization probes for JSPI when it is unavailable.
let reads = 0;
Object.defineProperty(WebAssembly, 'promising', {
    configurable: true,
    get() {
        reads += 1;
        return undefined;
    },
});
const plain = await instantiate(load, {});
assert.equal(reads, 1, 'one test for JSPI per instantiation');
assert.equal(plain.len('abc'), 3);
assert.equal(plain.count(), 1, 'post-return ran');

// A shim can reject access to the optional JSPI API and still run the component.
let rejectedReads = 0;
const shim = Object.create(WebAssembly, {
    promising: {
        get() {
            rejectedReads += 1;
            throw new Error('JSPI is unavailable');
        },
    },
});
const fallback = await instantiate(load, {}, undefined, { shim: { globals: { WebAssembly: shim } } });
assert.equal(rejectedReads, 1, 'the throwing getter is probed once');
assert.equal(fallback.len('abcde'), 5);
assert.equal(fallback.count(), 1, 'post-return ran');

// With JSPI available, both core functions go through WebAssembly.promising.
const wrapped = [];
Object.defineProperty(WebAssembly, 'promising', {
    configurable: true,
    writable: true,
    value: (fn) => {
        wrapped.push(fn);
        return fn;
    },
});
const jspi = await instantiate(load, {});
assert.equal(wrapped.length, 2, 'realloc and post-return are wrapped');
assert.equal(jspi.len('abcd'), 4);
assert.equal(jspi.count(), 1, 'post-return ran');
