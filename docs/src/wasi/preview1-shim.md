# Preview 1 shim

`@bytecodealliance/preview1-shim` supplies the `wasi_snapshot_preview1` imports for core Wasm
modules, including commands compiled for `wasm32-wasip1`. Instantiate a fresh host for each guest.

```js
import { WASI } from '@bytecodealliance/preview1-shim';

const wasi = new WASI({ args: ['hello'] });
const module = await WebAssembly.compileStreaming(fetch('hello.wasm'));
const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
const status = wasi.start(instance);
```

A command exports `memory` and `_start`. A reactor exports `memory` and may export
`_initialize`. For a reactor, call `wasi.initialize(instance)` before invoking its exports.

The default entry is an in-memory host that takes nested directory objects as preopens and
byte-oriented stdio handlers. It behaves the same in browsers and on Node.js. To give a guest
real host directories on Node.js, import `@bytecodealliance/preview1-shim/node`. It runs the
same host over `node:fs` instead of `node:wasi`, and also accepts host paths as preopens.
Both entries also accept storage adapters through the `filesystem` option, including one for the
browser's Origin Private File System and an interface for application-defined storage.
The package README includes examples for each and describes syscall coverage.
[Preview 1 shim README](https://github.com/bytecodealliance/jco/tree/main/packages/preview1-shim#readme)
