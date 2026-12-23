// Jco: packages/jco/test/node/zlib.js, "node:zlib runs with Node and deny providers in %s".
import { expect, test } from "vitest";

import { component, invoke } from "./lib.mjs";

test("node:zlib compresses, streams and fails as Node does", async () => {
    const wasm = await component("node-zlib");
    const { result } = await invoke(wasm, "run", [false], { grant: "zlib" });
    expect(JSON.parse(result)).toEqual({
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
    expect((await invoke(wasm, "run-async", [], { grant: "zlib" })).result).toBe(true);
});

test("node:zlib refused reports Jco's adapter-required code", async () => {
    const { result } = await invoke(await component("node-zlib"), "run", [true]);
    expect(JSON.parse(result)).toEqual({
        errors: Array(3).fill({ name: "Error", code: "ERR_JCO_ZLIB_ADAPTER_REQUIRED" }),
        constant: 4,
    });
});
