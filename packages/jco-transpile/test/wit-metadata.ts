import { fileURLToPath } from 'node:url';

import { assert, suite, test } from 'vitest';

import { componentWitMetadataForWorld } from '../src/wasm-tools.js';

const witPath = fileURLToPath(new URL('./fixtures/wit/world-metadata/world-metadata.wit', import.meta.url));
const proxyDirectory = new URL('./fixtures/wit/wasi-http-proxy/', import.meta.url);

const PACKAGED = {
    namespace: 'local',
    package: 'metadata',
    interface: 'packaged',
    version: { major: 1n, minor: 2n, patch: 3n, pre: undefined, build: undefined },
};

suite('WIT world metadata', () => {
    test.concurrent('reports packaged interfaces by package and inline interfaces by world key name', async () => {
        const metadata = await componentWitMetadataForWorld({ tag: 'path', val: witPath }, 'test');

        assert.deepStrictEqual(metadata.imports, [
            {
                namespace: 'wasi',
                package: 'cli',
                interface: 'environment',
                version: { major: 0n, minor: 2n, patch: 3n, pre: undefined, build: undefined },
            },
            // Inline interfaces have no package; they are known by their world key name.
            { namespace: undefined, package: undefined, interface: 'log', version: undefined },
            PACKAGED,
        ]);
        // World-level functions such as `now` are not interfaces and are not reported.
        assert.deepStrictEqual(metadata.exports, [
            { namespace: undefined, package: undefined, interface: 'api', version: undefined },
            PACKAGED,
        ]);
    });

    test.concurrent('resolves sibling WIT packages and their dependencies from a file path', async () => {
        const directory = { tag: 'path', val: fileURLToPath(proxyDirectory) } as const;
        const file = { tag: 'path', val: fileURLToPath(new URL('wasi-http.wit', proxyDirectory)) } as const;
        const metadata = await componentWitMetadataForWorld(file, 'command-extended');

        assert.isTrue(
            metadata.exports.some(
                ({ namespace, package: packageName, interface: name }) =>
                    namespace === 'wasi' && packageName === 'http' && name === 'incoming-handler',
            ),
        );
        assert.deepStrictEqual(metadata, await componentWitMetadataForWorld(directory, 'command-extended'));
    });
});
