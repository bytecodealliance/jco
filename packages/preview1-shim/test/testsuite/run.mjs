import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Load only the regular files and directories provided by the test runner. */
function readTree(path) {
    return Object.fromEntries(
        readdirSync(path, { withFileTypes: true }).map((entry) => {
            const child = join(path, entry.name);
            if (entry.isDirectory()) {
                return [entry.name, readTree(child)];
            }
            if (entry.isFile()) {
                return [entry.name, readFileSync(child)];
            }
            throw new Error(`unexpected fixture type: ${child}`);
        }),
    );
}

// The Node host mounts the runner's directory itself. The default host copies it into memory.
const hostFilesystem = process.env.PREVIEW1_HOST === 'node';
const { WASIShim } = await import(
    hostFilesystem ? '@bytecodealliance/preview1-shim/node' : '@bytecodealliance/preview1-shim'
);
const [path, json] = process.argv.slice(2);
const { args, env, root } = JSON.parse(json);
const wasi = new WASIShim({
    sandbox: {
        args,
        env,
        preopens: root ? { '/': hostFilesystem ? root : readTree(root) } : {},
    },
    stdout: (bytes) => process.stdout.write(Buffer.from(bytes)),
    stderr: (bytes) => process.stderr.write(Buffer.from(bytes)),
});
const { instance } = await WebAssembly.instantiate(readFileSync(path), wasi.getImportObject());
process.exitCode = wasi.start(instance);
