import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import puppeteer from 'puppeteer';
import pkg from '../package.json' with { type: 'json' };

/** Serve the published browser entry and test guests over a cross-origin-isolated localhost origin. */
async function serveFixtures(t) {
    const root = new URL('../', import.meta.url);
    const entry = pkg.exports['.'].default;
    const imports = { [pkg.name]: entry };
    const server = createServer(async (request, response) => {
        response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');

        if (request.url === '/') {
            response.setHeader('Content-Type', 'text/html');
            response.end(
                `<!doctype html><script type="importmap">${JSON.stringify({ imports })}</script>`,
            );
            return;
        }

        const path = request.url ?? '';
        if (
            !/^\/(?:dist\/(?:browser|common)\/[\w-]+\.js|test\/fixtures\/[\w-]+\.(?:wasm|mjs))$/.test(
                path,
            )
        ) {
            response.writeHead(404).end();
            return;
        }
        try {
            const bytes = await readFile(new URL(path.slice(1), root));
            response.setHeader(
                'Content-Type',
                path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
            );
            response.end(bytes);
        } catch {
            response.writeHead(404).end();
        }
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/`;
}

test('Chromium browser host', async (t) => {
    const origin = await serveFixtures(t);
    const browser = await puppeteer.launch({
        executablePath: process.env.PUPPETEER_PATH ?? process.env.PUPPETEER_EXECUTABLE_PATH,
        args: (process.env.TEST_PUPPETEER_LAUNCH_ARGS ?? '').split(/[,\s]+/).filter(Boolean),
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin);

    await t.test('stream a command and read its preopened file after memory growth', async () => {
        const result = await page.evaluate(async () => {
            const { WASI } = await import('@bytecodealliance/preview1-shim');
            let output = '';
            const wasi = new WASI({
                preopens: { '/': { message: 'browser' } },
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
        });
        assert.deepEqual(result, { output: 'browser', status: 17 });
    });

    await t.test('a future clock wait reports ENOTSUP on the UI thread', async () => {
        const errno = await page.evaluate(async () => {
            const { WASI } = await import('@bytecodealliance/preview1-shim');
            const timer = new WASI();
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
        });
        assert.equal(errno, 58);
    });

    await t.test('shared guest memory decodes paths and default console output', async () => {
        const result = await page.evaluate(async () => {
            const { WASI } = await import('@bytecodealliance/preview1-shim');
            const lines = [];
            const log = console.log;
            console.log = (line) => lines.push(line);
            try {
                const wasi = new WASI({ preopens: { '/': { file: 'x' } } });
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
        });
        assert.deepEqual(result, { shared: true, stat: 0, write: 0, lines: ['λ'] });
    });

    await t.test('a worker can sleep and use Web Crypto with shared guest memory', async () => {
        const result = await page.evaluate(
            () =>
                new Promise((resolve, reject) => {
                    const worker = new Worker('./test/fixtures/worker.mjs', { type: 'module' });
                    worker.onmessage = ({ data }) => {
                        worker.terminate();
                        resolve(data);
                    };
                    worker.onerror = ({ message }) => {
                        worker.terminate();
                        reject(new Error(message));
                    };
                }),
        );
        assert.deepEqual(result, { poll: 0, events: 1, userdata: 42, random: 0, filled: true });
    });
});
