// Vitest configuration for the suites that drive `jco-node-run`: Jco's fixtures
// (tests/conformance) and Jco's examples (tests/examples). `cargo test` runs them through
// tests/suites.rs, which builds the runner and names it in JCO_NODE_RUN.
import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["tests/**/*.test.mjs"],
        // Two suites import Jco's build modules to componentize as its own tests do. Those load as
        // plain Node modules: run through Vitest's transform, their dynamic imports fail.
        server: { deps: { external: [/[\\/]packages[\\/]jco[\\/]dist[\\/]/] } },
        // Every test starts its own host process on its own ports and temporary directories, so
        // tests in a file run concurrently unless a suite opts out with `describe.sequential`.
        sequence: { concurrent: true },
        // How many run at once is bounded by what a test costs, not by what it shares: each host
        // process compiles its component on every core when it starts. Past these limits tests
        // only time out waiting for each other; raise them (`--maxWorkers`, `--maxConcurrency`)
        // on a machine with cores and memory to spare.
        maxWorkers: "50%",
        maxConcurrency: 2,
        // Covers a first run, where a test waits its turn to componentize its fixture (about a
        // minute each, a few at a time), and an example's own e2e test, which takes minutes.
        testTimeout: 45 * 60_000,
        hookTimeout: 60_000,
    },
});
