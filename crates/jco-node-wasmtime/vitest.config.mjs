// On a cold cache this suite builds the guest component before running it.
import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["tests/conformance/**/*.test.mjs"],
        testTimeout: 10 * 60_000,
    },
});
