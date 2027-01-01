import assert from 'node:assert/strict';
import { test } from 'node:test';

import { breakingChangeInReleaseNotes } from './breaking-change-rule.mjs';

const ACCEPTED = [
    'feat(jco): add x',
    'feat: change without a scope',
    'feat(jco)!: drop x',
    'docs(jco)!: drop x',
    'feat(jco)!: drop x\n\nBREAKING CHANGE: x is gone',
    'feat(jco): drop x\n\nbody\n\nBREAKING-CHANGE: x is gone\nuse y',
    'feat(jco): drop x\n\nRefs: #1\nBREAKING CHANGE: x is gone',
    'feat(jco): add x\n\nThis is not a\nbreaking change to y, nor a BREAKING CHANGE: footer',
];

const REJECTED = [
    // Footers that git-cliff ignores
    'feat(jco): drop x\n\nBREAKING CHANGE:',
    'feat(jco)!: drop x\n\nBREAKING CHANGE:',
    'feat(jco): drop x\n\nBREAKING CHANGE x is gone',
    'feat(jco): drop x\n\nBREAKING CHANGE : x is gone',
    'feat(jco): drop x\n\nBREAKING CHANGES: x is gone',
    'feat(jco): drop x\n\nBREAKING: x is gone',
    'feat(jco): drop x\n\nBreaking Change: x is gone',
    'feat(jco): drop x\n\n**BREAKING CHANGE**: x is gone',
    'feat(jco): drop x\n\n- BREAKING CHANGE: x is gone',
    'feat(jco): drop x\n\nbody\nBREAKING CHANGE: x is gone',
    'feat(jco): drop x\nBREAKING CHANGE: x is gone',
    // Commits that no cliff.toml includes
    'feat!: drop x',
    'ci(ops)!: drop x',
    'build(jco): drop x\n\nBREAKING CHANGE: x is gone',
];

for (const raw of ACCEPTED) {
    test(`accepts ${JSON.stringify(raw)}`, () => assert.deepEqual(breakingChangeInReleaseNotes({ raw }), [true]));
}

for (const raw of REJECTED) {
    test(`rejects ${JSON.stringify(raw)}`, () => assert.equal(breakingChangeInReleaseNotes({ raw })[0], false));
}
