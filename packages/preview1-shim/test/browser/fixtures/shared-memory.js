import { WASIShim } from '@bytecodealliance/preview1-shim';

export default async function run() {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
        const wasi = new WASIShim({ sandbox: { preopens: { '/': { file: 'x' } } } });
        const { instance } = await WebAssembly.instantiateStreaming(
            fetch('./test/fixtures/shared.wasm'),
            wasi.getImportObject(),
        );
        wasi.initialize(instance);
        const { buffer } = instance.exports.memory;
        const bytes = new Uint8Array(buffer);
        const view = new DataView(buffer);
        const encoder = new TextEncoder();
        bytes.set(encoder.encode('file'), 64);
        const stat = wasi.wasiImport.path_filestat_get(3, 0, 64, 4, 128);
        bytes.set(encoder.encode('λ\n'), 256);
        view.setUint32(0, 256, true);
        view.setUint32(4, 3, true);
        const write = wasi.wasiImport.fd_write(1, 0, 1, 8);
        return { shared: buffer instanceof SharedArrayBuffer, stat, write, lines };
    } finally {
        console.log = log;
    }
}
