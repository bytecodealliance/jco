import { breakingChangeInReleaseNotes } from './scripts/ci/breaking-change-rule.mjs';

const config = {
    extends: ['@commitlint/config-conventional'],
    // Set the options here rather than name a preset: commitlint 19, which the CI action uses, silently
    // ignores the installed preset and then rejects the `!` of a breaking change.
    parserPreset: {
        parserOpts: {
            headerPattern: /^(\w*)(?:\((.*)\))?!?: (.*)$/,
            breakingHeaderPattern: /^(\w*)(?:\((.*)\))?!: (.*)$/,
            headerCorrespondence: ['type', 'scope', 'subject'],
            noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
        },
    },
    plugins: [{ rules: { 'breaking-change-in-release-notes': breakingChangeInReleaseNotes } }],
    rules: {
        'type-enum': [
            2,
            'always',
            [
                'build',
                'chore',
                'ci',
                'debug',
                'docs',
                'feat',
                'fix',
                'perf',
                'refactor',
                'release',
                'revert',
                'style',
                'test',
                'sec', // security
            ],
        ],
        'scope-enum': [
            2,
            'always',
            [
                // General
                'deps',
                'deps-dev',
                'examples',
                'ci',
                'ops',
                'docs',
                'tests',
                'ai',
                // Projects
                'jco',
                'node-fs',
                'node-wasmtime',
                'bare-jco',
                'bindgen',
                'p1-shim',
                'p2-shim',
                'p3-shim',
                'transpile',
                'rolldown-plugin-jco',
                'runtime',
                'std',
            ],
        ],
        'breaking-change-in-release-notes': [2, 'always'],
        'scope-case': [2, 'always', 'lower-case'],
        'body-max-line-length': [1, 'always', 100],
    },
};

export default config;
