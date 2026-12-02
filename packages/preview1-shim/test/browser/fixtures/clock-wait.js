import { WASIShim } from '@bytecodealliance/preview1-shim';

export default async function run() {
    const timer = new WASIShim();
    const memory = new WebAssembly.Memory({ initial: 1 });
    const { instance } = await WebAssembly.instantiateStreaming(
        fetch('./test/fixtures/reactor.wasm'),
        { host: { memory } },
    );
    timer.initialize(instance);
    const view = new DataView(memory.buffer);
    view.setUint32(16, 1, true);
    view.setBigUint64(24, 10_000_000_000n, true);
    return timer.wasiImport.poll_oneoff(0, 64, 1, 128);
}
