import { defineConfig } from 'vitest/config';

const DEFAULT_TIMEOUT_MS = 1000 * 60 * 2; // 2m

const REPORTERS = process.env.GITHUB_ACTIONS ? ['verbose', 'github-actions'] : ['verbose'];

export default defineConfig({
    test: {
        reporters: REPORTERS,
        include: ['test/*.js', 'test/browser/*.js'],
        exclude: ['test/helpers.js', 'test/browser/common.js'],
        passWithNoTests: false,
        testTimeout: DEFAULT_TIMEOUT_MS,
        hookTimeout: DEFAULT_TIMEOUT_MS,
        teardownTimeout: DEFAULT_TIMEOUT_MS,
        pool: 'forks',
    },
});
