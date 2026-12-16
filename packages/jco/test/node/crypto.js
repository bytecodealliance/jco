import { expect, test } from "vitest";

import { hasJspi } from "../common.js";
import { componentizeFixture, transpileComponent } from "../helpers.js";

test.skipIf(!hasJspi)(
    "reads node:crypto randomness from wasi:random@0.2 in an async QuickJS component",
    async () => {
        // Jco adds the wasi:random/random@0.2.12 import, whose get-random-bytes takes a u64.
        const { componentPath } = await componentizeFixture({
            fixture: "node-crypto-random",
            entry: "source.js",
            bundle: true,
            extraArgs: ["--backend", "quickjs"],
        });
        const { modulePath } = await transpileComponent({ componentPath, name: "crypto-random" });
        const component = await import(modulePath);
        expect(JSON.parse(component.run())).toEqual({
            bytes: 16,
            uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        });
    },
    600_000,
);
