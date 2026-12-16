/* global TextDecoder */
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { fileURLToPath, URL } from 'node:url';

import { suite, test, assert } from 'vitest';

import { componentNew, componentEmbed, parse } from '../src/wasm-tools.js';
import { transpileBytes, generateGuestTypes, unlinkedRuntimeBase } from './transpilation.js';
import { getTmpDir, loadTranspiledComponent, typeCheck } from './helpers.js';

const typescriptFixturesDir = fileURLToPath(new URL('./fixtures/typescript/', import.meta.url));

suite(`TypeScript`, async () => {
    const versionedImports = {
        'one version': {
            wat: `
                (component
                    (import "test:versioned/host@0.1.0" (instance $host
                        (export "greet" (func (result u32)))))
                    (alias export $host "greet" (func $greet))
                    (core func $lowered-greet (canon lower (func $greet)))
                    (core module $module
                        (import "host" "greet" (func $greet (result i32)))
                        (func (export "run") (result i32) call $greet))
                    (core instance $instance (instantiate $module
                        (with "host" (instance (export "greet" (func $lowered-greet))))))
                    (func (export "run") (result u32) (canon lift (core func $instance "run"))))
            `,
            host: { greet: () => 12 },
            hostSource: '{ greet: () => 12 }',
            expected: 12,
        },
        'two versions': {
            wat: `
                (component
                    (import "test:versioned/host@0.1.0" (instance $host
                        (export "greet" (func (result u32)))))
                    (alias export $host "greet" (func $greet))
                    (core func $lowered-greet (canon lower (func $greet)))
                    (import "test:versioned/host@0.2.0" (instance $other-host
                        (export "answer" (func (result u32)))))
                    (alias export $other-host "answer" (func $answer))
                    (core func $lowered-answer (canon lower (func $answer)))
                    (core module $module
                        (import "host" "greet" (func $greet (result i32)))
                        (import "host" "answer" (func $answer (result i32)))
                        (func (export "run") (result i32) call $greet call $answer i32.add))
                    (core instance $instance (instantiate $module
                        (with "host" (instance
                            (export "greet" (func $lowered-greet))
                            (export "answer" (func $lowered-answer))))))
                    (func (export "run") (result u32) (canon lift (core func $instance "run"))))
            `,
            host: { greet: () => 12, answer: () => 30 },
            hostSource: '{ greet: () => 12, answer: () => 30 }',
            expected: 42,
        },
    };

    for (const instantiation of ['async', 'sync'] as const) {
        for (const [name, { wat, host, hostSource, expected }] of Object.entries(versionedImports)) {
            test.concurrent(`versioned interface imports, ${name}, agree with ${instantiation} instantiation`, async () => {
                const component = await parse(wat);
                const imports = { 'test:versioned/host': host };
                const { dir, instance, cleanup } = await loadTranspiledComponent(component, { instantiation }, imports);
                try {
                    assert.strictEqual(instance.run(), expected);
                    const testFile = join(dir, 'consumer.mts');
                    const module = instantiation === 'async' ? 'Promise<WebAssembly.Module>' : 'WebAssembly.Module';
                    await writeFile(
                        testFile,
                        `import { instantiate, type ImportObject } from './component.js';
                        const imports = { 'test:versioned/host': ${hostSource} } satisfies ImportObject;
                        export function run(load: (path: string) => ${module}) {
                            return instantiate(load, imports);
                        }`,
                    );
                    assert.deepStrictEqual(typeCheck([testFile]), []);
                } finally {
                    await cleanup();
                }
            });
        }
    }

    for (const instantiation of ['async', 'sync'] as const) {
        test.concurrent(`custom WebAssembly types (${instantiation})`, async () => {
            const component = await componentNew(
                await componentEmbed({
                    witSource: 'package test:globals; world test { export run: func(); }',
                    dummy: true,
                }),
            );
            const { files } = await transpileBytes(component, { name: 'component', instantiation });
            const dir = await getTmpDir();
            try {
                // The fixtures import the generated types as a sibling module, so they
                // are copied next to them before compilation.
                await writeFile(join(dir, 'component.d.ts'), files['component.d.ts']);
                const fixtures = ['instantiate-options.mts'];
                if (instantiation === 'async') {
                    fixtures.push('instantiate-options.async.mts');
                }
                const testFiles = await Promise.all(
                    fixtures.map(async (fixture) => {
                        const testFile = join(dir, fixture);
                        await copyFile(join(typescriptFixturesDir, fixture), testFile);
                        return testFile;
                    }),
                );
                assert.deepStrictEqual(typeCheck(testFiles), []);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });
    }

    for (const instantiation of ['async', 'sync'] as const) {
        // Only bindings that contain their runtime configure logging per instance.
        const runtimes = [
            { runtime: 'bundled', cmRuntimeEsModule: undefined, fixture: 'instantiate-options.debug.mts' },
            {
                runtime: 'external',
                cmRuntimeEsModule: unlinkedRuntimeBase,
                fixture: 'instantiate-options.external-runtime.mts',
            },
        ];
        for (const { runtime, cmRuntimeEsModule, fixture } of runtimes) {
            test.concurrent(`debug option types (${instantiation}, ${runtime} runtime)`, async () => {
                const component = await componentNew(
                    await componentEmbed({
                        witSource: 'package test:debug; world test { export run: func(); }',
                        dummy: true,
                    }),
                );
                const { files } = await transpileBytes(component, {
                    name: 'component',
                    instantiation,
                    cmRuntimeEsModule,
                });
                const dir = await getTmpDir();
                try {
                    await writeFile(join(dir, 'component.d.ts'), files['component.d.ts']);
                    const testFile = join(dir, fixture);
                    await copyFile(join(typescriptFixturesDir, fixture), testFile);
                    assert.deepStrictEqual(typeCheck([testFile]), []);
                } finally {
                    await rm(dir, { recursive: true, force: true });
                }
            });
        }
    }

    test.concurrent(`TS aliasing`, async () => {
        const witSource = await readFile(
            fileURLToPath(new URL(`./fixtures/wit/issue-365/issue-365.wit`, import.meta.url)),
            'utf8',
        );
        const component = await componentNew(
            await componentEmbed({
                witSource,
                dummy: true,
            }),
        );

        const { files } = await transpileBytes(component, { name: 'issue' });

        const dtsSource = new TextDecoder().decode(files['issue.d.ts']);

        assert.ok(dtsSource.includes(`export type Bar = import('./interfaces/test-issue-types.js').Bar;`));
    });

    test.concurrent(`TS types`, async () => {
        const witSource = await readFile(
            fileURLToPath(new URL(`./fixtures/wit/issue-480/issue-480.wit`, import.meta.url)),
            'utf8',
        );
        const component = await componentNew(
            await componentEmbed({
                witSource,
                dummy: true,
            }),
        );

        const { files } = await transpileBytes(component, { name: 'issue' });

        const dtsSource = new TextDecoder().decode(files['interfaces/test-issue-types.d.ts']);

        assert.ok(dtsSource.includes(`export function foobarbaz(): Array<Value | undefined>;`));
    });

    test.concurrent(`Disposable interface generation (host types)`, async () => {
        const witSource = await readFile(
            fileURLToPath(new URL(`./fixtures/wit/disposable-resources/disposable-resources.wit`, import.meta.url)),
            'utf8',
        );
        const component = await componentNew(
            await componentEmbed({
                witSource,
                dummy: true,
            }),
        );

        const { files } = await transpileBytes(component, { name: 'disposable' });

        const mainDtsSource = new TextDecoder().decode(files['disposable.d.ts']);
        assert(
            [`export class Database implements Disposable {`, `[Symbol.dispose](): void;`].every(
                (s) => !mainDtsSource.includes(s),
            ),
            'host-provided world-level Database resource should not require Disposable',
        );

        const interfaceDtsSource = new TextDecoder().decode(
            files['interfaces/test-disposable-resources-resources.d.ts'],
        );
        assert(
            [
                `export class FileHandle implements Disposable {`,
                `export class Connection implements Disposable {`,
                `[Symbol.dispose](): void;`,
            ].every((s) => !interfaceDtsSource.includes(s)),
            'host-provided FileHandle/Connection resource imports should not require Disposable',
        );

        const exportedInterfaceDtsSource = new TextDecoder().decode(
            files['interfaces/exports/test-disposable-resources-exported-resources.d.ts'],
        );
        assert(
            [`export class Transaction implements Disposable {`, `[Symbol.dispose](): void;`].every((s) =>
                exportedInterfaceDtsSource.includes(s),
            ),
            'component-exported Transaction resource should implement Disposable',
        );
    });

    // NOTE: When generating guest types, the generated import shims provided *will*
    // have automatically generated disposal code, and thus we should have Disposable implementations
    test.concurrent(`Disposable interface generation (guest-types, import) `, async () => {
        const witPath = fileURLToPath(
            new URL(`./fixtures/wit/disposable-resources/disposable-resources.wit`, import.meta.url),
        );

        const files = await generateGuestTypes(witPath);
        const mainDtsSource = new TextDecoder().decode(files['disposable.d.ts']);
        assert.isFalse(
            [`export class Database implements Disposable {`, `[Symbol.dispose](): void;`].every((s) =>
                mainDtsSource.includes(s),
            ),
            'Database resource should implement Disposable interface',
        );

        const interfaceDtsSource = new TextDecoder().decode(
            files['interfaces/test-disposable-resources-resources.d.ts'],
        );
        assert(
            [
                `export class FileHandle implements Disposable {`,
                `export class Connection implements Disposable {`,
                `[Symbol.dispose](): void;`,
            ].every((s) => interfaceDtsSource.includes(s)),
            'FileHandle/Connection resources should implement Disposable interface',
        );

        const exportedInterfaceDtsSource = new TextDecoder().decode(
            files['interfaces/exports/test-disposable-resources-exported-resources.d.ts'],
        );
        assert(
            [`export class Transaction implements Disposable {`, `[Symbol.dispose](): void;`].every(
                (s) => !exportedInterfaceDtsSource.includes(s),
            ),
            'guest-provided Transaction implementation should not require Disposable',
        );
    });

    // Regression test for https://github.com/bytecodealliance/jco/issues/1708
    //
    // In `--instantiation` mode the world's exports are wrapped in an
    // `export interface {World} { ... }`. The `Result`/`Option` helper type
    // aliases required by exported functions must be emitted at the top level,
    // outside that interface, otherwise the generated `.d.ts` is invalid
    // TypeScript (a type alias is not a valid interface member).
    test.concurrent(`helper type aliases stay at top level in instantiation mode (issue 1708)`, async () => {
        const witSource = await readFile(
            fileURLToPath(new URL(`./fixtures/wit/issue-1708/issue-1708.wit`, import.meta.url)),
            'utf8',
        );
        const component = await componentNew(
            await componentEmbed({
                witSource,
                dummy: true,
            }),
        );

        const { files } = await transpileBytes(component, {
            name: 'issue',
            instantiation: 'async',
        });

        const dtsSource = new TextDecoder().decode(files['issue.d.ts']);

        // Both the `Result` (from the `result<...>` export) and the `Option`
        // (from the `option<...>` export) helper aliases must be present...
        assert.include(
            dtsSource,
            `export type Result<T, E> = { tag: 'ok', val: T } | { tag: 'err', val: E };`,
            'Result helper type alias should be emitted',
        );
        assert.include(
            dtsSource,
            `export type Option<T> = { tag: 'none' } | { tag: 'some', val: T };`,
            'Option helper type alias should be emitted',
        );

        // ...and both must appear after the closing brace of the world
        // interface, i.e. at the top level rather than nested inside the
        // interface body.
        const interfaceOpenPos = dtsSource.indexOf(`export interface Root {`);
        const interfaceClosePos = dtsSource.indexOf(`}`, interfaceOpenPos);
        const resultAliasPos = dtsSource.indexOf(`export type Result<T, E>`);
        const optionAliasPos = dtsSource.indexOf(`export type Option<T>`);
        assert.ok(interfaceOpenPos !== -1, 'world interface should be generated in instantiation mode');
        assert.ok(
            resultAliasPos > interfaceClosePos,
            'Result helper type alias must be emitted outside the world interface',
        );
        assert.ok(
            optionAliasPos > interfaceClosePos,
            'Option helper type alias must be emitted outside the world interface',
        );
    });

    // Companion to the issue 1708 test above: the default (non-instantiation)
    // mode shares the helper-alias emission path, so guard against regressions
    // there too. In this mode the world exports are top-level `export function`
    // declarations (no `export interface {World}` wrapper), and the helper
    // aliases are likewise emitted at the top level.
    test.concurrent(`helper type aliases stay at top level in default mode (issue 1708)`, async () => {
        const witSource = await readFile(
            fileURLToPath(new URL(`./fixtures/wit/issue-1708/issue-1708.wit`, import.meta.url)),
            'utf8',
        );
        const component = await componentNew(
            await componentEmbed({
                witSource,
                dummy: true,
            }),
        );

        const { files } = await transpileBytes(component, { name: 'issue' });

        const dtsSource = new TextDecoder().decode(files['issue.d.ts']);

        // Exports are plain top-level functions, not interface members.
        assert.ok(
            dtsSource.includes(`export function parseConfig(source: string): string;`),
            'exported functions should be emitted as top-level declarations',
        );
        // The default mode does not wrap exports in an interface.
        assert.ok(
            !dtsSource.includes(`export interface Root {`),
            'default mode should not generate a world interface wrapper',
        );
        // Both helper aliases are present (and therefore at the top level).
        assert.ok(
            dtsSource.includes(`export type Result<T, E> = { tag: 'ok', val: T } | { tag: 'err', val: E };`),
            'Result helper type alias should be emitted',
        );
        assert.ok(
            dtsSource.includes(`export type Option<T> = { tag: 'none' } | { tag: 'some', val: T };`),
            'Option helper type alias should be emitted',
        );
    });

    // Async-lifted functions that are sync lowered must return promises
    // that callers can resolve however they choose to.
    test.concurrent(`sync lowered async fn returns Promse<T> (guest-types)`, async () => {
        const witPath = fileURLToPath(new URL(`./fixtures/wit/async-flat-param-adder/test.wit`, import.meta.url));
        const files = await generateGuestTypes(witPath);
        const interfaceDtsSource = new TextDecoder().decode(files['interfaces/exports/test1-test2-test3.d.ts']);
        assert(interfaceDtsSource.includes('test4(a: number, b: number): Promise<number>'), 'test4 returns a Promise');
    });
});
