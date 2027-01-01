// Jco: packages/jco/test/node/child-process.js, "componentizes and calls through the opt-in Node
// host". The children are real host processes, so `node` must be on the PATH the guest sees.
import assert from "node:assert/strict";

import { test } from "vitest";

import { component, invoke } from "./lib.mjs";

const build = () =>
    component("node-child-process", { entry: "source.js", world: "test", args: ["--backend", "starlingmonkey"] });

// The fixture's programs: `node`, and the shell `execSync` runs its command in.
const PROGRAMS = [process.execPath, "/bin/sh"];

test("node:child_process with the interface granted and its programs allowed", async () => {
    const wasm = await build();
    const options = { grant: "child-process", inheritEnv: true, allowExec: PROGRAMS };
    const { result } = await invoke(wasm, "run", [], options);
    assert.deepEqual(result, {
        execFile: "exec file",
        spawn: "spawn input",
        status: 0,
        shell: process.version,
    });
});

test("node:child_process refused traps with Jco's adapter-required code", async () => {
    const wasm = await build();
    await assert.rejects(invoke(wasm, "run", [], { inheritEnv: true }), (error) => {
        assert.match(error.message, /ERR_JCO_CHILD_PROCESS_ADAPTER_REQUIRED/);
        return true;
    });
});

test("node:child_process granted is refused the same way until the host allows programs", async () => {
    // A grant is the workload's to list; running native code is the host operator's to allow.
    const wasm = await build();
    await assert.rejects(invoke(wasm, "run", [], { grant: "child-process", inheritEnv: true }), (error) => {
        assert.match(error.message, /ERR_JCO_CHILD_PROCESS_ADAPTER_REQUIRED/);
        return true;
    });
});

test("node:child_process starts no program the host did not list", async () => {
    const wasm = await build();
    const options = { grant: "child-process", inheritEnv: true, allowExec: ["/bin/true"] };
    await assert.rejects(invoke(wasm, "run", [], options), (error) => {
        assert.match(error.stderr, /spawnSync node EACCES/);
        return true;
    });
});
