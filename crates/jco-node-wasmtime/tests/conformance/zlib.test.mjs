// Jco: packages/jco/test/node/zlib.js, "node:zlib runs with Node and deny providers in %s".
import assert from "node:assert/strict";

import { test } from "vitest";

import { component, invoke } from "./lib.mjs";

test("node:zlib compresses, streams and fails as Node does", async () => {
    const wasm = await component("node-zlib");
    const { result } = await invoke(wasm, "run", [false], { grant: "zlib" });
    assert.deepEqual(JSON.parse(result), {
        identity: true,
        roundTrips: Array(5).fill(true),
        incremental: true,
        streamText: "firstsecond",
        streamType: true,
        bytesWritten: 11,
        checksum: 0xcbf43926,
        info: true,
        corrupt: { name: "Error", code: "Z_DATA_ERROR" },
    });
    assert.equal((await invoke(wasm, "run-async", [], { grant: "zlib" })).result, true);
});

test("node:zlib refused reports Jco's adapter-required code", async () => {
    const { result } = await invoke(await component("node-zlib"), "run", [true]);
    assert.deepEqual(JSON.parse(result), {
        errors: Array(3).fill({ name: "Error", code: "ERR_JCO_ZLIB_ADAPTER_REQUIRED" }),
        constant: 4,
    });
});
