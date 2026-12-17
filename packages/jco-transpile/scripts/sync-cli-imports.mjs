// Read the same defaults as the CLI, before either package has been built.
import { readFile, writeFile } from 'node:fs/promises';
import { DEFAULT_NODE_CAPABILITY_MAP } from '../../jco/src/cmd/node-capability-map.ts';
import { defaultWasiShims } from '../src/wasi-shims.ts';

const target = new URL('../../../crates/js-component-bindgen/src/config/cli-imports.tsv', import.meta.url);
const imports = { ...defaultWasiShims(), ...DEFAULT_NODE_CAPABILITY_MAP };
const expected = Object.keys(imports)
    .sort()
    .map((key) => `${key}\t${imports[key]}\n`)
    .join('');

if (process.argv.includes('--check')) {
    const current = await readFile(target, 'utf8');
    if (current.replaceAll('\r\n', '\n') !== expected) {
        console.error('cli-imports.tsv is stale; run `node packages/jco-transpile/scripts/sync-cli-imports.mjs`');
        process.exitCode = 1;
    }
} else {
    await writeFile(target, expected);
}
