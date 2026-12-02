import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { assert, suite, test } from 'vitest';

import { transpile } from '../src/transpile.js';

import { COMPONENT_FIXTURES_DIR, P3_COMPONENT_FIXTURES_DIR } from './common.js';
import { getTmpDir, typeCheck } from './helpers.js';
import { writeFiles } from './transpilation.js';

/** Fixture directories whose components all have their declarations checked. */
const FIXTURE_DIRS = [
    join(COMPONENT_FIXTURES_DIR, 'runtime'),
    join(P3_COMPONENT_FIXTURES_DIR, 'general'),
    join(P3_COMPONENT_FIXTURES_DIR, 'cli'),
    join(P3_COMPONENT_FIXTURES_DIR, 'http'),
];

/**
 * List the component binaries in the fixture directories.
 *
 * @returns absolute paths of the components
 */
async function fixtureComponents(): Promise<string[]> {
    const lists = await Promise.all(
        FIXTURE_DIRS.map(async (dir) =>
            (await readdir(dir)).filter((file) => file.endsWith('.wasm')).map((file) => join(dir, file)),
        ),
    );
    return lists.flat().sort();
}

// The declarations generated for every fixture compile under `strict`, so that
// TypeScript consumers with strict settings can use the bindings as generated.
suite('strict declarations', () => {
    for (const instantiation of [undefined, 'async'] as const) {
        // Transpiling every fixture and type-checking them together takes a while.
        const timeout = 180_000;
        test(
            `fixtures compile with strict settings (instantiation: ${instantiation ?? 'none'})`,
            { timeout },
            async () => {
                const dir = await getTmpDir();
                try {
                    const declarations = await Promise.all(
                        (await fixtureComponents()).map(async (path) => {
                            const name = basename(path, '.wasm').replace(/\.component$/, '');
                            const { files } = await transpile(path, {
                                name,
                                instantiation,
                                // Keep each component's files apart, as they may share names.
                                outDir: name,
                            });
                            const generated = Object.fromEntries(
                                Object.entries(files).filter(([file]) => file.endsWith('.d.ts')),
                            );
                            await writeFiles(generated, { baseDir: dir });
                            return Object.keys(generated).map((file) => join(dir, file));
                        }),
                    );
                    assert.isNotEmpty(declarations.flat());
                    assert.deepStrictEqual(typeCheck(declarations.flat()), []);
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            },
        );
    }
});
