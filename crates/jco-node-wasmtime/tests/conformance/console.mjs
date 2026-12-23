// Jco: packages/jco/test/node/console.js, "componentizes and runs default and custom consoles".
import { expect, test } from "vitest";

import { component, invoke } from "./lib.mjs";

test("node:console writes to the component's stdout and stderr", async () => {
    const wasm = await component("node-console");
    const { result, stdout, stderr } = await invoke(wasm, "run", [], { grant: "console" });
    expect(stderr).toBe("guest stderr\n");
    expect(stdout).toBe("guest stdout 24\nguest: 1\ngroup\n  nested\n");
    expect(result).toBe("custom stdout\n|custom stderr\nAssertion failed: assertion 1\n");
});

test("node:console refused traps with Jco's adapter-required code", async () => {
    const wasm = await component("node-console");
    await expect(invoke(wasm, "run", [])).rejects.toMatchObject({
        trap: true,
        message: expect.stringMatching(/ERR_JCO_CONSOLE_ADAPTER_REQUIRED/),
    });
});
