import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { rolldown } from 'rolldown';
import { describe, expect, test } from 'vitest';

import { transpile } from '../src/transpile.js';

import { COMPONENT_FIXTURES_DIR, P3_COMPONENT_FIXTURES_DIR } from './common.js';

/**
 * Absolute size budgets, in gzipped bytes, for the minified JavaScript that
 * representative components transpile to with the bundled runtime.
 *
 * A budget leaves about a tenth of headroom over the size measured when it was
 * set. Lower it when a change makes output smaller; raise it only with a reason.
 * Run with `JCO_SIZE_BUDGET_REPORT=1` to print the measured sizes.
 */
const COMPONENT_BUDGETS: Record<string, { path: string; gzip: number }> = {
    numbers: { path: `${COMPONENT_FIXTURES_DIR}/runtime/numbers.component.wasm`, gzip: 37_500 },
    lists: { path: `${COMPONENT_FIXTURES_DIR}/runtime/lists.component.wasm`, gzip: 44_000 },
    'resource-borrow-simple': {
        path: `${COMPONENT_FIXTURES_DIR}/runtime/resource_borrow_simple.component.wasm`,
        gzip: 24_500,
    },
    'p3-cli-hello-stdout': { path: `${P3_COMPONENT_FIXTURES_DIR}/cli/p3-cli-hello-stdout.wasm`, gzip: 58_000 },
    'p3-http-echo': { path: `${P3_COMPONENT_FIXTURES_DIR}/http/p3-http-echo.wasm`, gzip: 67_000 },
    'async-transmit-caller': { path: `${P3_COMPONENT_FIXTURES_DIR}/general/async-transmit-caller.wasm`, gzip: 64_000 },
};

/**
 * Absolute size budgets, in gzipped bytes, for the minified async core of the
 * Component Model runtime: each intrinsics module with all that it reaches.
 */
const RUNTIME_BUDGETS: Record<string, number> = {
    'async-task': 16_500,
    waitable: 3_000,
    stream: 12_500,
    future: 8_500,
};

const REPORT = Boolean(process.env.JCO_SIZE_BUDGET_REPORT);

/**
 * Check a measured size against its budget, or print it when reporting.
 *
 * @param label - what was measured
 * @param gzip - the measured gzipped size, in bytes
 * @param budget - the budget, in bytes
 */
function checkBudget(label: string, gzip: number, budget: number) {
    if (REPORT) {
        console.log(`size budget: ${label}: ${gzip} bytes gzipped (budget ${budget})`);
        return;
    }
    expect(gzip, `${label} is ${gzip} bytes gzipped, over its budget of ${budget}`).toBeLessThanOrEqual(budget);
}

/**
 * Bundle and minify a module of the built runtime with everything it reaches.
 *
 * @param entry - path of the module within the runtime package's `dist`
 * @returns the minified source
 */
async function bundleRuntimeModule(entry: string): Promise<string> {
    const input = fileURLToPath(new URL(`../../jco-cm-runtime/dist/${entry}`, import.meta.url));
    const build = await rolldown({ input, platform: 'neutral', external: (id) => id.startsWith('node:') });
    try {
        const { output } = await build.generate({ format: 'esm', minify: true, codeSplitting: false });
        return output.map((chunk) => (chunk.type === 'chunk' ? chunk.code : '')).join('');
    } finally {
        await build.close();
    }
}

describe('size budgets', () => {
    for (const [name, { path, gzip: budget }] of Object.entries(COMPONENT_BUDGETS)) {
        test.concurrent(`bundled bindings of ${name}`, async () => {
            const { files } = await transpile(path, { name, minify: true, emitTypescriptDeclarations: false });
            const js = Object.entries(files)
                .filter(([file]) => file.endsWith('.js'))
                .map(([, source]) => Buffer.from(source))
                .reduce((total, source) => Buffer.concat([total, source]), Buffer.alloc(0));
            checkBudget(name, gzipSync(js, { level: 9 }).length, budget);
        });
    }

    for (const [name, budget] of Object.entries(RUNTIME_BUDGETS)) {
        test.concurrent(`runtime intrinsics/${name}`, async () => {
            const code = await bundleRuntimeModule(`intrinsics/${name}.js`);
            checkBudget(`intrinsics/${name}`, gzipSync(code, { level: 9 }).length, budget);
        });
    }

    // Bindings of a purely synchronous component keep none of the async scheduler,
    // which the bundled runtime only reaches through async built-ins.
    test.concurrent('bundled bindings of a synchronous component leave out the async scheduler', async () => {
        const { path } = COMPONENT_BUDGETS.numbers;
        const { files } = await transpile(path, { name: 'numbers', emitTypescriptDeclarations: false });
        const js = Object.entries(files)
            .filter(([file]) => file.endsWith('.js'))
            .map(([, source]) => Buffer.from(source).toString())
            .join('\n');
        for (const name of [
            'driverLoop',
            'WaitableSet',
            'streamRead',
            'futureRead',
            'InternalStream',
            'InternalFuture',
        ]) {
            expect(js, `synchronous bindings reference ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`));
        }
    });
});
