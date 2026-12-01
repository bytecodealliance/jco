# Preview 1 shim

`@bytecodealliance/preview1-shim` supplies the `wasi_snapshot_preview1` imports for core Wasm
modules, including commands compiled for `wasm32-wasip1`. Instantiate a fresh host for each guest.

```js
import { WASI } from '@bytecodealliance/preview1-shim/browser';

const wasi = new WASI({ args: ['hello'] });
const module = await WebAssembly.compileStreaming(fetch('hello.wasm'));
const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
const status = wasi.start(instance);
```

A command exports `memory` and `_start`. A reactor exports `memory` and may export
`_initialize`. For a reactor, call `wasi.initialize(instance)` before invoking its exports.

The example uses the in-memory browser host. The default entry selects the native host on
Node.js, which accepts host directory paths as preopens and descriptor numbers for stdio.
The browser host takes nested directory objects and byte-oriented stdio handlers, and also
runs on Node.js. Code bundled for more than one platform should import `/node` or `/browser`
explicitly, because the two hosts take different options. The package README includes examples
for both environments and describes browser syscall coverage.
[Preview 1 shim README](https://github.com/bytecodealliance/jco/tree/main/packages/preview1-shim#readme)
