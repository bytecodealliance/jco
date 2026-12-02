import {
    WASIShim,
    OpfsFilesystemAdapter,
    loadOpfsCapability,
} from '@bytecodealliance/preview1-shim';

export default async function run() {
    const storage = await navigator.storage.getDirectory();
    await storage.removeEntry('preview1-test', { recursive: true }).catch(() => {});
    const directory = await storage.getDirectoryHandle('preview1-test', { create: true });
    const seed = await (
        await directory.getFileHandle('seed.txt', { create: true })
    ).createWritable();
    await seed.write('seeded');
    await seed.close();

    const module = await WebAssembly.compileStreaming(fetch('./test/fixtures/reactor.wasm'));
    const mount = async (adapter) => {
        const wasi = new WASIShim({
            filesystem: {
                adapter,
                preopens: { '/data': await loadOpfsCapability(directory) },
            },
        });
        const memory = new WebAssembly.Memory({ initial: 1 });
        wasi.initialize(await WebAssembly.instantiate(module, { host: { memory } }));
        const bytes = new Uint8Array(memory.buffer);
        const view = new DataView(memory.buffer);
        const at = (offset) => (text) => {
            const data = new TextEncoder().encode(text);
            bytes.set(data, offset);
            return [offset, data.length];
        };
        return { wasi, abi: wasi.wasiImport, bytes, view, at: at(64), to: at(128) };
    };
    const read = (wasi, path) => {
        try {
            return new TextDecoder().decode(wasi.readFile('/data', path));
        } catch (error) {
            return error.code;
        }
    };
    const stored = async (path) => {
        try {
            let handle = directory;
            const parts = path.split('/');
            for (const part of parts.slice(0, -1)) {
                handle = await handle.getDirectoryHandle(part);
            }
            return await (await (await handle.getFileHandle(parts.at(-1))).getFile()).text();
        } catch {
            return undefined;
        }
    };

    const adapter = new OpfsFilesystemAdapter();
    const { wasi, abi, bytes, view, at, to } = await mount(adapter);
    const seeded = read(wasi, 'seed.txt');
    const calls = [
        abi.path_create_directory(3, ...at('sub')),
        abi.path_open(3, 0, ...at('sub/out.txt'), 9, 64n, 0n, 0, 0),
    ];
    const fd = view.getUint32(0, true);
    bytes.set(new TextEncoder().encode('persisted'), 256);
    view.setUint32(8, 256, true);
    view.setUint32(12, 9, true);
    calls.push(
        abi.fd_write(fd, 8, 1, 16),
        abi.fd_close(fd),
        abi.path_symlink(...to('sub/out.txt'), 3, ...at('link')),
        abi.path_unlink_file(3, ...at('seed.txt')),
    );

    // Changes are written once the guest returns to the event loop, without a flush.
    // The file can appear before its contents do, so wait for both.
    let automatic;
    for (let tries = 0; tries < 100 && !automatic; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        automatic = await stored('sub/out.txt');
    }
    await adapter.dispose();

    const reloaded = await mount(new OpfsFilesystemAdapter());
    const names = [];
    for await (const [name] of directory.entries()) {
        names.push(name);
    }
    return {
        seeded,
        calls,
        automatic,
        link: read(reloaded.wasi, 'link'),
        removed: read(reloaded.wasi, 'seed.txt'),
        names: names.sort(),
    };
}
