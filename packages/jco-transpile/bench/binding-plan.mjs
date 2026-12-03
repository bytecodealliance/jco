import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import puppeteer from 'puppeteer';
import { rolldown } from 'rolldown';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const runtime = join(root, 'packages/jco-cm-runtime/dist');
const streaming = join(root, 'packages/jco-transpile/dist/streaming/index.js');
const vendor = join(root, 'packages/jco-transpile/vendor');
const planScript = join(root, 'examples/components/binding-plan/plan.mjs');
const directory = await mkdtemp(join(tmpdir(), 'jco-plan-bench-'));
const rounds = Number(process.env.ROUNDS ?? 9);
const chunkDelay = Number(process.env.CHUNK_DELAY_MS ?? 2);
const fixtures = ['counter', 'code'];
const modes = ['aot', 'plan', 'buffered', 'stream'];
// Generated bindings in the browser need the release bindgen: `pnpm build:release` in jco-transpile
const withBindgen = process.env.BENCH_BINDGEN === '1';
if (withBindgen) {
    modes.push('bindgen');
}
const jsco = process.env.JSCO_ENTRY;
if (jsco) {
    modes.push('jsco');
}
const files = new Map();

/** Build each benchmark entry with the same browser bundler and minifier. */
async function bundle(source, output, plugins = []) {
    const entry = output + '.entry.mjs';
    await writeFile(entry, source);
    const build = await rolldown({
        input: entry,
        platform: 'browser',
        external: /^node:/,
        resolve: { alias: { '@bytecodealliance/jco-cm-runtime': runtime } },
        plugins,
    });
    try {
        await build.write({
            dir: dirname(output),
            entryFileNames: basename(output),
            chunkFileNames: 'chunks/[name]-[hash].js',
            format: 'esm',
            minify: true,
        });
    } finally {
        await build.close();
    }
}

/** Keep the wire image and its raw size separate, including gzip framing per asset. */
async function asset(url, path) {
    const bytes = await readFile(path);
    files.set(url, { raw: bytes.length, body: gzipSync(bytes, { level: 9 }) });
}

/** Serve every file under `dir` at `prefix`. */
async function assets(prefix, dir) {
    for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
        if (entry.isFile()) {
            const path = join(entry.parentPath, entry.name);
            await asset(prefix + path.slice(dir.length + 1).replaceAll('\\', '/'), path);
        }
    }
}

/** Prepare bundled Jco output, the build-time plan, and the `/streaming` export. */
async function prepare() {
    const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
    const example = (name, ...args) =>
        run('cargo', [
            'run',
            '--quiet',
            '--locked',
            '-p',
            'js-component-bindgen',
            '--features',
            'external-runtime',
            '--example',
            name,
            '--',
            ...args,
        ]);
    const executor = JSON.stringify(join(runtime, 'experimental/binding-plan.js'));
    const shared = join(directory, 'stream.js');
    // Load components through `@bytecodealliance/jco-transpile/streaming`
    await bundle(
        `import {loadComponent} from ${JSON.stringify(streaming)};
        export async function run(input, compile, buffer, useBindingPlan) {
            let response = await input;
            if (buffer) response = new Response(await response.arrayBuffer());
            const component = await loadComponent(response, {
                useBindingPlan,
                compileStreaming: compile,
                runtime: new URL('/runtime/', location.href).href,
            });
            return (await component.instantiate()).next();
        }`,
        shared,
    );
    await asset('/stream.js', shared);
    if (withBindgen) {
        // Generated bindings import the runtime by URL, and the bindgen loads its core modules by URL
        await assets('/runtime/', runtime);
        for (const file of await readdir(vendor)) {
            if (file.startsWith('js-component-bindgen-component') && file.endsWith('.wasm')) {
                await asset('/vendor/' + file, join(vendor, file));
            }
        }
    }
    const planEntry = join(directory, 'plan.js');
    await bundle(
        `import {prepareBindingPlan} from ${executor};
        export async function run(input, compile) {
            const response = await input;
            const create = await prepareBindingPlan(await response.json(), name => compile(fetch(new URL(name, response.url))));
            return (await create()).next();
        }`,
        planEntry,
    );
    await asset('/plan.js', planEntry);

    if (jsco) {
        const entry = join(directory, 'jsco.js');
        await bundle(
            `import {createComponent} from ${JSON.stringify(jsco)};
            export async function run(input, compile) {
                const component = await createComponent(await input, {noJspi: true, compileStreaming: compile});
                return (await component.instantiate({})).exports.next();
            }`,
            entry,
        );
        await asset('/jsco.js', entry);
    }
    for (const chunk of await readdir(join(directory, 'chunks'))) {
        await asset('/chunks/' + chunk, join(directory, 'chunks', chunk));
    }

    const fixture = await readFile(join(root, 'examples/components/binding-plan/counter.wat'), 'utf8');
    let random = 0x12345678;
    const functions = Array.from({ length: 32768 }, () => {
        random = (Math.imul(1664525, random) + 1013904223) | 0;
        return '(func (result i32) i32.const ' + random + ')';
    }).join('\n');
    for (const name of fixtures) {
        const dir = join(directory, name);
        await mkdir(dir);
        const wat = join(dir, 'guest.wat');
        const component = join(dir, 'guest.wasm');
        await writeFile(
            wat,
            name === 'counter' ? fixture : fixture.replace('(core module $state', '(core module $state\n' + functions),
        );
        run('wasm-tools', ['parse', wat, '-o', component]);
        run('node', [planScript, component, dir]);
        example('transpile', component, dir, '--instantiation', '--no-nodejs-compat', '--runtime=' + runtime + '/');
        const generated = JSON.stringify(join(dir, 'guest.js'));
        await bundle(
            `import {instantiate} from ${generated};
            export async function run(base, compile) {
                const instance = await instantiate(name => compile(fetch(new URL(name, base))), {});
                return instance.next();
            }`,
            join(dir, 'aot.js'),
        );
        // The plan script writes human-readable JSON. Deploy it compactly.
        const plan = join(dir, 'plan.json');
        await writeFile(plan, JSON.stringify(JSON.parse(await readFile(plan, 'utf8'))));
        for (const file of await readdir(dir)) {
            if (file.endsWith('.wasm') || ['plan.json', 'aot.js'].includes(file)) {
                await asset('/' + name + '/' + file, join(dir, file));
            }
        }
    }
}

/** Pace each gzipped HTTP response independently to make download and compile overlap observable. */
async function serve(request, response) {
    if (request.url === '/') {
        return response.end('<!doctype html>');
    }
    const file = files.get(request.url);
    if (!file) {
        response.writeHead(404);
        return response.end();
    }
    const content = request.url.endsWith('.wasm')
        ? 'application/wasm'
        : request.url.endsWith('.js')
          ? 'text/javascript'
          : 'application/json';
    await delay(5);
    response.writeHead(200, {
        'content-type': content,
        'content-encoding': 'gzip',
        'cache-control': 'no-store',
        'content-length': file.body.length,
    });
    for (let offset = 0; offset < file.body.length && !response.destroyed; offset += 8192) {
        if (offset) {
            await delay(chunkDelay);
        }
        response.write(file.body.subarray(offset, offset + 8192));
    }
    response.end();
}

/** Use a fresh context per observation. A warm observation preloads the selected JS entry. */
async function measure(browser, address, fixture, mode, warm) {
    const context = await browser.createBrowserContext();
    try {
        const page = await context.newPage();
        await page.goto(address);
        return await page.evaluate(
            async ({ fixture, mode, warm }) => {
                const base = new URL('/' + fixture + '/', location.href);
                const streamed = ['buffered', 'stream', 'bindgen'].includes(mode);
                const entry = mode === 'aot' ? base + 'aot.js' : streamed ? '/stream.js' : '/' + mode + '.js';
                if (warm) {
                    await import(entry);
                }
                const start = performance.now();
                let firstCompile;
                const compile = (response) => {
                    firstCompile ??= performance.now() - start;
                    return WebAssembly.compileStreaming(response);
                };
                let input = mode === 'aot' ? base : fetch(new URL(mode === 'plan' ? 'plan.json' : 'guest.wasm', base));
                let eof;
                if (mode !== 'plan' && mode !== 'aot') {
                    input = input.then(
                        (response) =>
                            new Response(
                                response.body.pipeThrough(
                                    new TransformStream({
                                        flush() {
                                            eof = performance.now() - start;
                                        },
                                    }),
                                ),
                            ),
                    );
                }
                const { run } = await import(entry);
                const value = await run(input, compile, mode === 'buffered', mode !== 'bindgen');
                const elapsed = performance.now() - start;
                await new Promise((resolve) => setTimeout(resolve, 0));
                const resources = performance
                    .getEntriesByType('resource')
                    .map((e) => ({ url: new URL(e.name).pathname, end: e.responseEnd - start }));
                return { value, elapsed, firstCompile, eof, resources };
            },
            { fixture, mode, warm },
        );
    } finally {
        await context.close();
    }
}

let browser;
let server;
try {
    assert.ok(Number.isInteger(rounds) && rounds > 0);
    assert.ok(Number.isFinite(chunkDelay) && chunkDelay >= 0);
    await prepare();
    server = createServer((req, res) => serve(req, res).catch((error) => res.destroy(error)));
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    browser = await puppeteer.launch({
        pipe: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    });
    const samples = [];
    for (let round = 0; round < rounds; round++) {
        for (const fixture of fixtures) {
            for (const warm of [false, true]) {
                for (let index = 0; index < modes.length; index++) {
                    const mode = modes[(index + round) % modes.length];
                    const data = await measure(
                        browser,
                        'http://127.0.0.1:' + server.address().port,
                        fixture,
                        mode,
                        warm,
                    );
                    assert.equal(data.value, 2);
                    samples.push({ fixture, mode, warm, ...data });
                }
            }
        }
    }
    console.log(
        JSON.stringify({
            browser: await browser.version(),
            rounds,
            chunkDelay,
            assets: Object.fromEntries(
                [...files].map(([path, file]) => [path, { raw: file.raw, gzip: file.body.length }]),
            ),
            samples,
        }),
    );
} finally {
    if (browser) {
        await browser.close();
    }
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, force: true });
}
