import { join } from 'node:path';

import { assert, expect, suite, test } from 'vitest';

import { P3_COMPONENT_FIXTURES_DIR } from '../../common.js';
import { setupAsyncTest } from '../../helpers.js';

// Canonical ABI `lift_borrow` lends the handle to the subtask, and `resource.drop`
// traps on a lent handle until the resolution of the subtask is delivered.
suite('handles lent to async host imports', () => {
    for (const useList of [false, true]) {
        const setup = async () => {
            const disposed: Thing[] = [];
            class Thing {
                [Symbol.dispose]() {
                    disposed.push(this);
                }
            }
            const pending: (() => void)[] = [];
            const use = () => new Promise<void>((resolve) => pending.push(resolve));
            const { instance, cleanup } = await setupAsyncTest({
                component: {
                    name: 'host-import-lend',
                    path: join(P3_COMPONENT_FIXTURES_DIR, 'host-import/lend.wat'),
                    imports: {
                        'test:lend/host': { Thing, make: () => new Thing(), useOne: use, useList: use },
                    },
                },
            });
            return { instance, cleanup, disposed, pending };
        };
        const name = useList ? 'list of borrows' : 'borrow';

        test.concurrent(`${name}: dropping during the call traps`, async () => {
            const { instance, cleanup, disposed, pending } = await setup();
            try {
                await expect(instance.run(useList, true)).rejects.toThrow(
                    /cannot remove owned resource while borrowed/,
                );
                assert.lengthOf(pending, 1);
                assert.lengthOf(disposed, 0);
            } finally {
                await cleanup();
            }
        });

        test.concurrent(`${name}: dropping after the call resolves succeeds`, async ({ expect }) => {
            const { instance, cleanup, disposed, pending } = await setup();
            try {
                for (let call = 1; call <= 3; call++) {
                    const run = instance.run(useList, false);
                    await expect.poll(() => pending.length).toBe(1);
                    assert.lengthOf(disposed, (call - 1) * 2);
                    pending.pop()!();
                    await run;
                    assert.lengthOf(disposed, call * 2);
                }
            } finally {
                await cleanup();
            }
        });
    }
});
