import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { rolldown } from 'rolldown';
import { transpileBytes, writeFiles } from '../../dist/index.js';

const runtime = '@bytecodealliance/jco-cm-runtime';
const root = await mkdtemp(join(tmpdir(), 'jco-export-count-'));

/** Give every export a distinct core definition, and exercise every generated binding. */
function fixture(count) {
    const indices = Array.from({ length: count }, (_, index) => index);
    return new TextEncoder().encode(`(component (core module $m
        ${indices.map((i) => `(func (export "f${i}") (param i32) (result i32) local.get 0 i32.const ${i} i32.add)`).join('\n')})
        (core instance $i (instantiate $m))
        ${indices.map((i) => `(func (export "f${i}") (param "n" u32) (result u32) (canon lift (core func $i "f${i}")))`).join('\n')})`);
}

/** Report minified JS with and without the provider, including compressed distribution bytes. */
async function sizes(entry, includeRuntime) {
    const bundle = await rolldown({
        input: entry,
        platform: 'node',
        logLevel: 'silent',
        external: (id) => !includeRuntime && id.startsWith(runtime + '/'),
    });
    try {
        const { output } = await bundle.generate({ minify: true, format: 'esm' });
        const bytes = Buffer.from(output[0].code);
        return [bytes.length, gzipSync(bytes, { level: 9 }).length];
    } finally {
        await bundle.close();
    }
}

try {
    const scope = join(root, 'node_modules', '@bytecodealliance');
    await mkdir(scope, { recursive: true });
    await symlink(new URL('../../../jco-cm-runtime/', import.meta.url), join(scope, 'jco-cm-runtime'), 'junction');
    const scenarios = [];
    for (const count of [1, 32]) {
        for (const target of ['current', 'compatible', 'fast']) {
            const name = target + count;
            const { files } = await transpileBytes(fixture(count), {
                name,
                instantiation: 'async',
                cmRuntimeEsModule: runtime,
                cmRuntimeTarget: target === 'compatible' ? target : 'current',
                perfSyncFastPath: target === 'fast',
            });
            await writeFiles(files, { baseDir: root });
            const entry = join(root, name + '.js');
            const { instantiate } = await import(pathToFileURL(entry));
            const guest = await instantiate(undefined, {});
            const custom = await instantiate(undefined, {}, (module, imports) =>
                WebAssembly.instantiate(module, imports),
            );
            for (let i = 0; i < count; i++) {
                assert.equal(guest['f' + i](0xffffffff), (0xffffffff + i) >>> 0);
            }
            const [bindings] = await sizes(entry, false);
            const [bundle, gzip] = await sizes(entry, true);
            for (const [loader, instance] of [
                ['default', guest],
                ['custom', custom],
            ]) {
                scenarios.push({ target, count, loader, bindings, bundle, gzip, run: instance.f0, samples: [] });
            }
        }
    }
    // Rotate order across rounds. Emit all samples so callers can assess noise.
    const iterations = 50000;
    for (let round = 0; round <= 6; round++) {
        for (let offset = 0; offset < scenarios.length; offset++) {
            const scenario = scenarios[(round + offset) % scenarios.length];
            const start = performance.now();
            let sum = 0;
            for (let i = 0; i < iterations; i++) {
                sum += scenario.run(i);
            }
            const nsPerCall = ((performance.now() - start) * 1e6) / iterations;
            assert.equal(sum, (iterations * (iterations - 1)) / 2);
            if (round) {
                scenario.samples.push(Math.round(nsPerCall));
            }
        }
    }
    console.log(
        JSON.stringify(
            scenarios.map(({ run: _run, ...row }) => row),
            null,
            2,
        ),
    );
} finally {
    await rm(root, { recursive: true, force: true });
}
