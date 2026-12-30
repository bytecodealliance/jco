import { cp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { Browser } from 'puppeteer';
import { afterAll, assert, beforeAll, suite, test } from 'vitest';

import { ASYNC_WASI_IMPORTS } from '../../src/constants.js';
import { externalRuntime, runtimeBase, transpileBytes, writeFiles } from '../transpilation.js';
import { WEBIDL_FIXTURES_DIR, COMPONENT_FIXTURES_DIR } from '../common.js';
import { componentize, getTmpDir, runBrowserCase, setupAsyncTest, startTestWebServer } from '../helpers.js';
import { closeBrowser, launchBrowser } from './helpers.js';

const TRANSPILE_CASE_MODULE = '/jco-transpile/test/fixtures/browser/transpile.js';
const JSPI_CASE_MODULE = '/jco-transpile/test/fixtures/browser/jspi.js';
const RUNTIME_COMPONENTS_URL = '/jco-transpile/test/fixtures/components/runtime';

/**
 * Components transpiled by the in-browser transpilation test.
 *
 * Each one is transpiled, evaluated and instantiated against the preview2-shim browser
 * build. This covers running bindgen in a browser rather than codegen correctness, which
 * codegen.ts already covers for every fixture in Node, so the default is a small set picked
 * for distinct component shapes rather than every fixture on disk.
 *
 * As elsewhere in the suite, COMPONENT_FIXTURES can be set to a comma-separated list of
 * file names to transpile a different set.
 */
const DEFAULT_BROWSER_COMPONENTS = [
    'lists.component.wasm',
    'records.component.wasm',
    'resources.component.wasm',
    'flavorful.component.wasm',
    'results.component.wasm',
    'many_arguments.component.wasm',
];

const BROWSER_COMPONENTS = (env.COMPONENT_FIXTURES?.split(',') ?? DEFAULT_BROWSER_COMPONENTS)
    .map((name) => name.trim())
    // NOTE: bindgen takes binary components, so WAT fixtures cannot be used here
    .filter((name) => name.endsWith('.wasm'));

suite('Browser', () => {
    let browser: Browser;
    let serverPort: number;
    let closeServer: () => Promise<void>;
    let tmpDir: string;

    beforeAll(async () => {
        tmpDir = await getTmpDir();
        if (runtimeBase !== undefined) {
            // The browser loads the runtime from the test server, so it must be a local directory.
            if (!runtimeBase.startsWith('file:')) {
                throw new Error(`browser tests need a runtime in a local directory, not ${runtimeBase}`);
            }
            await cp(new URL(runtimeBase), join(tmpDir, 'cm-runtime'), { recursive: true });
        }
        const server = await startTestWebServer({
            routes: [
                { urlPrefix: '/tmpdir/', basePathURL: pathToFileURL(`${tmpDir}/`) },
                { basePathURL: new URL('../../../', import.meta.url) },
            ],
        });
        serverPort = server.serverPort;
        closeServer = server.cleanup;
        browser = await launchBrowser({
            args: [
                '--enable-experimental-webassembly-jspi',
                '--flag-switches-begin',
                '--enable-features=WebAssemblyExperimentalJSPI',
                '--flag-switches-end',
            ],
        });
    });

    afterAll(async () => {
        await closeBrowser(browser);
        await closeServer?.();
        await rm(tmpDir, { recursive: true, force: true });
    });

    test('transpiles and instantiates components in the browser', async () => {
        assert.isNotEmpty(BROWSER_COMPONENTS, 'no components selected for browser transpilation');

        // NOTE: all components are handled by a single page, so the bindgen component
        // is only fetched and instantiated once for the whole set
        const results = (await runBrowserCase({
            browser,
            serverPort,
            module: TRANSPILE_CASE_MODULE,
            exportName: 'transpile',
            args: [
                BROWSER_COMPONENTS.map((name) => `${RUNTIME_COMPONENTS_URL}/${name}`),
                externalRuntime ? `http://localhost:${serverPort}/tmpdir/cm-runtime/` : undefined,
            ],
        })) as { path: string; ok: boolean; exports?: string[]; error?: string }[];

        const failures = results.filter((result) => !result.ok);
        assert.deepStrictEqual(
            failures.map(({ path }) => path),
            [],
            `failed in the browser:\n${failures.map(({ path, error }) => `  ${path}: ${error}`).join('\n')}`,
        );
        assert.deepStrictEqual(
            results.map(({ path }) => path),
            BROWSER_COMPONENTS.map((name) => `${RUNTIME_COMPONENTS_URL}/${name}`),
            'not every selected component was reported on',
        );
        for (const { path, exports } of results) {
            assert.isNotEmpty(exports, `instantiating [${path}] produced no exports`);
        }
    });

    for (const fixture of ['dom', 'console']) {
        test(`runs the ${fixture} Web IDL component`, async () => {
            const { component } = await componentize({
                sourcePath: join(WEBIDL_FIXTURES_DIR, `${fixture}.js`),
                disableFeatures: ['clocks', 'random', 'stdio'],
                witPath: join(WEBIDL_FIXTURES_DIR, `${fixture}.wit`),
                worldName: `${fixture === 'dom' ? 'window' : fixture}-test`,
            });
            const outDir = resolve(tmpDir, fixture);
            const { files } = await transpileBytes(component, {
                name: fixture,
                cmRuntimeEsModule: externalRuntime ? '../cm-runtime/' : undefined,
            });
            await writeFiles(files, { baseDir: outDir });
            await runBrowserCase({ browser, serverPort, module: `/tmpdir/${fixture}/${fixture}.js` });
        });
    }

    test('a JSPI guest posts the same list of strings with either exnref setting', async () => {
        const fixture = fileURLToPath(new URL('../fixtures/browser/post-strings/', import.meta.url));
        const { component } = await componentize({
            sourcePath: join(fixture, 'guest.js'),
            witPath: join(fixture, 'world.wit'),
            disableFeatures: ['fetch-event'],
        });
        const echo = createServer((request, response) => {
            response.setHeader('Access-Control-Allow-Origin', '*');
            request.pipe(response);
        });
        try {
            await new Promise<void>((resolve, reject) => {
                echo.once('error', reject);
                echo.listen(0, '127.0.0.1', resolve);
            });
            const address = echo.address();
            assert.ok(address && typeof address === 'object');
            const url = `http://127.0.0.1:${address.port}/echo`;
            const values = ['alpha', '', 'βeta', '🍰'];
            for (const exnref of [false, true]) {
                const dir = `post-strings-${exnref}`;
                const { files } = await transpileBytes(component, {
                    name: 'command',
                    asyncMode: 'jspi',
                    asyncImports: ASYNC_WASI_IMPORTS,
                    asyncExports: ['postValues'],
                    bindgenEnableWasmExnref: exnref,
                    cmRuntimeEsModule: externalRuntime ? '../cm-runtime/' : undefined,
                });
                await writeFiles(files, { baseDir: join(tmpDir, dir) });
                const body = await runBrowserCase({
                    browser,
                    serverPort,
                    module: `/tmpdir/${dir}/command.js`,
                    exportName: 'postValues',
                    args: [url, values],
                });
                assert.strictEqual(body, JSON.stringify(values));
            }
        } finally {
            await new Promise<void>((resolve) => echo.close(() => resolve()));
        }
    });

    test('runs an asynchronous component with JSPI', async () => {
        const outputDir = resolve(tmpDir, 'jspi');
        await mkdir(outputDir);
        const component = await setupAsyncTest({
            asyncMode: 'jspi',
            component: {
                name: 'async_call',
                path: join(COMPONENT_FIXTURES_DIR, 'runtime/async_call.component.wasm'),
                outputDir,
                skipInstantiation: true,
            },
            jco: {
                transpile: {
                    extraArgs: {
                        cmRuntimeEsModule: externalRuntime ? '../../cm-runtime/' : undefined,
                        asyncImports: ['something:test/test-interface#call-async'],
                        asyncExports: ['run-async'],
                    },
                },
            },
        });
        try {
            const value = await runBrowserCase({
                browser,
                serverPort,
                module: JSPI_CASE_MODULE,
                exportName: 'jspi',
                args: [`/tmpdir/jspi/async_call/async_call.js`],
            });
            assert.deepStrictEqual(value, { responseText: 'callAsync' });
        } finally {
            await component.cleanup();
        }
    });
});
