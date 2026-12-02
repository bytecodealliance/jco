# Preview 1 shim

[`@bytecodealliance/preview1-shim`][npm-p1-shim] implements `wasi_snapshot_preview1` for core
WebAssembly modules, including commands compiled for `wasm32-wasip1`, on Node.js and in browsers.
Unlike the Preview 2 and Preview 3 shims, it hosts core modules rather than transpiled components,
so `jco transpile` does not map imports to it.

```console
npm install @bytecodealliance/preview1-shim
```

| Subpath                                   | Contents                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `@bytecodealliance/preview1-shim`         | `WASIShim` with an in-memory filesystem, the same on every platform       |
| `@bytecodealliance/preview1-shim/browser` | Alias of the default entry                                                |
| `@bytecodealliance/preview1-shim/node`    | Node.js only: `WASIShim` that also mounts host directories over `node:fs` |

Each subpath also exports the filesystem adapters described [below](#storage-adapters).

## Instantiation and sandboxing

`WASIShim` builds the `wasi_snapshot_preview1` import object for one guest. Like the Preview 2
shim's `WASIShim`, it takes the guest's arguments, environment variables and preopens in
`sandbox`, all of which default to empty:

```js
import { WASIShim } from "@bytecodealliance/preview1-shim";

const shim = new WASIShim({
    sandbox: {
        args: ["hello"],
        env: { MODE: "sandboxed" },
        preopens: { "/data": { "input.txt": "hello\n" } }, // guest path to directory tree
    },
});
const module = await WebAssembly.compileStreaming(fetch("hello.wasm"));
const instance = await WebAssembly.instantiate(module, shim.getImportObject());
const status = shim.start(instance);
```

Instantiate a fresh shim for each guest. A command exports `memory` and `_start`, and
`shim.start(instance)` runs it and returns its exit status. A reactor exports `memory` and may
export `_initialize`; call `shim.initialize(instance)` before invoking its other exports.

Standard input is a byte array passed as `stdin`, and `stdout` and `stderr` take a function
called with each write. Without them, the default entry reads no input and prints complete lines
to the console, while the `/node` entry uses the process's standard streams.

## Host directories

On Node.js, the `WASIShim` from `@bytecodealliance/preview1-shim/node` also accepts host paths in
`sandbox.preopens`. It runs the same host over `node:fs`, not `node:wasi`:

```js
import { WASIShim } from "@bytecodealliance/preview1-shim/node";

const shim = new WASIShim({
    sandbox: { preopens: { "/data": "/tmp/guest-data" } }, // Node.js: guest path to host path
});
```

## Storage adapters

The `filesystem` option adds preopens from storage the application chooses, with the same adapter
model as the Preview 2 and 3 shims: `InMemoryFilesystemAdapter`, `OpfsFilesystemAdapter` for the
browser's Origin Private File System, or an application-defined `FilesystemAdapter`.

```js
const shim = new WASIShim({
    filesystem: { adapter, preopens: { "/data": capability } },
});
```

The package [README][p1-readme] has examples for each adapter and describes syscall coverage.

[npm-p1-shim]: https://www.npmjs.com/package/@bytecodealliance/preview1-shim
[p1-readme]: https://github.com/bytecodealliance/jco/tree/main/packages/preview1-shim#readme
