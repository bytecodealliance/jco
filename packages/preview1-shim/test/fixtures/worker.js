import { WASIShim } from '../../dist/browser/index.js';

const wasi = new WASIShim();
const { instance } = await WebAssembly.instantiateStreaming(
    fetch(new URL('./shared.wasm', import.meta.url)),
    wasi.getImportObject(),
);
wasi.initialize(instance);
const view = new DataView(instance.exports.memory.buffer);

// One relative monotonic clock subscription with a 10 ms timeout.
view.setBigUint64(0, 42n, true);
view.setUint32(16, 1, true);
view.setBigUint64(24, 10_000_000n, true);
const poll = wasi.wasiImport.poll_oneoff(0, 64, 1, 128);
const random = wasi.wasiImport.random_get(256, 65_537);
postMessage({
    poll,
    events: view.getUint32(128, true),
    userdata: Number(view.getBigUint64(64, true)),
    random,
    filled: new Uint8Array(view.buffer, 256, 65_537).some(Boolean),
});
