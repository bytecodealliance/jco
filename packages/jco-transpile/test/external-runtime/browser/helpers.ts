import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import type { Browser, BrowserContext } from 'puppeteer';

import { getTmpDir, startTestWebServer } from '../../helpers.js';

/** Run a test in its own context of a shared browser, with its own output directory and web server. */
export async function withBrowserContext(
    browser: Browser,
    run: (context: BrowserContext, serverPort: number, outDir: string) => Promise<void>,
) {
    const outDir = await getTmpDir();
    let context: BrowserContext | undefined;
    let closeServer: (() => Promise<void>) | undefined;
    try {
        const server = await startTestWebServer({
            routes: [
                { urlPrefix: '/tmpdir/', basePathURL: pathToFileURL(`${outDir}/`) },
                { basePathURL: new URL('../../../../', import.meta.url) },
            ],
        });
        closeServer = server.cleanup;
        context = await browser.createBrowserContext();
        await run(context, server.serverPort, outDir);
    } finally {
        await context?.close();
        await closeServer?.();
        await rm(outDir, { recursive: true, force: true });
    }
}
