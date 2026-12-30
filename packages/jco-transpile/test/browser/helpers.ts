import { env } from 'node:process';

import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';

/** The first start of Chrome on a loaded CI machine can take longer than Puppeteer's default of 30s */
const LAUNCH_TIMEOUT_MS = 1000 * 60 * 2;

/** Shorter than the test timeout on CI, so that a stalled call fails with the name of its protocol method */
const PROTOCOL_TIMEOUT_MS = 1000 * 60 * 2;

const CLOSE_TIMEOUT_MS = 1000 * 10;

export async function launchBrowser(options: LaunchOptions = {}): Promise<Browser> {
    return await puppeteer.launch({
        executablePath: env.PUPPETEER_PATH,
        timeout: LAUNCH_TIMEOUT_MS,
        protocolTimeout: PROTOCOL_TIMEOUT_MS,
        ...options,
    });
}

/** Close a browser, killing it if it does not exit: Puppeteer waits for the process without a time limit. */
export async function closeBrowser(browser: Browser | undefined): Promise<void> {
    if (!browser) {
        return;
    }
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), CLOSE_TIMEOUT_MS);
    });
    try {
        if (await Promise.race([browser.close(), expired])) {
            console.warn(`browser did not exit within ${CLOSE_TIMEOUT_MS}ms, killing it`);
            browser.process()?.kill('SIGKILL');
        }
    } finally {
        clearTimeout(timer);
    }
}
