import { WASIShim } from '@bytecodealliance/preview1-shim';

export default async function run() {
    let output = '';
    const wasi = new WASIShim({
        sandbox: { preopens: { '/': { message: 'browser' } } },
        stdout(chunk) {
            output += new TextDecoder().decode(chunk);
        },
    });
    const { instance } = await WebAssembly.instantiateStreaming(
        fetch('./test/fixtures/command.wasm'),
        wasi.getImportObject(),
    );
    const status = wasi.start(instance);
    return { output, status };
}
