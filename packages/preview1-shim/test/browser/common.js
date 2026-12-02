import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

import puppeteer from 'puppeteer';

import pkg from '../../package.json' with { type: 'json' };

/** Only the built browser entry, the test guests and the in-page fixtures are served. */
const SERVED =
    /^\/(?:dist\/(?:browser|common)\/[\w-]+\.js|test\/(?:browser\/)?fixtures\/[\w-]+\.(?:wasm|js))$/;

/**
 * Serve the published browser entry and test guests over a cross-origin-isolated localhost
 * origin, and launch a browser to load them. `cleanup` stops both.
 */
export async function startTestBrowser() {
    const root = new URL('../../', import.meta.url);
    const imports = { [pkg.name]: pkg.exports['.'].default };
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
        if (!SERVED.test(path)) {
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
    const origin = `http://127.0.0.1:${server.address().port}/`;
    const closeServer = () => new Promise((resolve) => server.close(resolve));

    let browser;
    try {
        browser = await puppeteer.launch({
            executablePath: process.env.PUPPETEER_PATH ?? process.env.PUPPETEER_EXECUTABLE_PATH,
            args: (process.env.TEST_PUPPETEER_LAUNCH_ARGS ?? '').split(/[,\s]+/).filter(Boolean),
        });
    } catch (error) {
        await closeServer();
        throw error;
    }

    return {
        /** Open a fresh page at the served origin. */
        async openPage() {
            const page = await browser.newPage();
            await page.goto(origin);
            return page;
        },
        async cleanup() {
            await browser.close();
            await closeServer();
        },
    };
}

/**
 * Run the default export of `test/browser/fixtures/<name>.js` in a fresh page and return its
 * result. The in-page code lives in served modules, so it reaches the browser untransformed.
 */
export async function runInPage(harness, name) {
    const page = await harness.openPage();
    try {
        return await page.evaluate(
            `import('/test/browser/fixtures/${name}.js').then((fixture) => fixture.default())`,
        );
    } finally {
        await page.close();
    }
}
