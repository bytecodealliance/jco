import { afterAll, assert, beforeAll, suite, test } from 'vitest';

import { runInPage, startTestBrowser } from './common.js';

suite('Chromium', () => {
    /** One browser for the suite; each test opens its own page. */
    let harness;

    beforeAll(async () => {
        harness = await startTestBrowser();
    });

    afterAll(async () => {
        await harness?.cleanup();
    });

    test.concurrent('stream a command and read its preopened file after memory growth', async () => {
        const result = await runInPage(harness, 'command');
        assert.deepEqual(result, { output: 'browser', status: 17 });
    });

    test.concurrent('a future clock wait reports ENOTSUP on the UI thread', async () => {
        const errno = await runInPage(harness, 'clock-wait');
        assert.strictEqual(errno, 58);
    });

    test.concurrent('shared guest memory decodes paths and default console output', async () => {
        const result = await runInPage(harness, 'shared-memory');
        assert.deepEqual(result, { shared: true, stat: 0, write: 0, lines: ['λ'] });
    });

    test.concurrent('the OPFS adapter persists guest changes across reloads', async () => {
        const result = await runInPage(harness, 'opfs');
        assert.deepEqual(result, {
            seeded: 'seeded',
            calls: [0, 0, 0, 0, 0, 0],
            automatic: 'persisted',
            link: 'persisted',
            removed: 'ENOENT',
            names: ['.__wasi_symlinks__.json', 'sub'],
        });
    });

    test.concurrent('a worker can sleep and use Web Crypto with shared guest memory', async () => {
        const result = await runInPage(harness, 'worker');
        assert.deepEqual(result, { poll: 0, events: 1, userdata: 42, random: 0, filled: true });
    });
});
