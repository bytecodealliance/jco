import { join } from 'node:path';

import { assert, suite, test } from 'vitest';

import { P3_COMPONENT_FIXTURES_DIR } from '../../common.js';
import { setupAsyncTest } from '../../helpers.js';

// Canonical ABI `lift_borrow` also lends a handle that is itself a borrow, and
// `resource.drop` traps on it until the resolution of the subtask is delivered.
suite('borrow handles lent to async calls', () => {
    for (const callee of ['host', 'guest']) {
        const setup = async () => {
            class Thing {}
            const pending: (() => void)[] = [];
            const { instance, cleanup } = await setupAsyncTest({
                component: {
                    name: `borrow-lend-${callee}`,
                    path: join(P3_COMPONENT_FIXTURES_DIR, 'borrow-lend', `${callee}.wat`),
                    imports: {
                        'test:borrow-lend/host': {
                            Thing,
                            use: () => new Promise<void>((resolve) => pending.push(resolve)),
                        },
                    },
                },
            });
            return { instance, cleanup, pending, thing: new Thing() };
        };

        test.concurrent(`${callee} callee: dropping during the call traps`, async ({ expect }) => {
            const { instance, cleanup, pending, thing } = await setup();
            try {
                await expect(instance.run(thing, true)).rejects.toThrow(/cannot remove borrow handle while lent/);
                assert.lengthOf(pending, 1);
            } finally {
                await cleanup();
            }
        });

        test.concurrent(`${callee} callee: dropping after the call resolves succeeds`, async ({ expect }) => {
            const { instance, cleanup, pending, thing } = await setup();
            try {
                for (let call = 0; call < 3; call++) {
                    const run = instance.run(thing, false);
                    await expect.poll(() => pending.length).toBe(1);
                    pending.pop()!();
                    await run;
                }
            } finally {
                await cleanup();
            }
        });
    }
});
