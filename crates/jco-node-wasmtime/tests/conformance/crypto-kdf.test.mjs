import assert from "node:assert/strict";
import { join } from "node:path";

import { test } from "vitest";

import * as node from "./fixtures/node-crypto-kdf/component.js";
import { component, invoke } from "./lib.mjs";

/** Build the fixture with `node:crypto` deriving keys through `jco:node/crypto-kdf`. */
function fixture() {
    return component("node-crypto-kdf", {
        fixtures: join(import.meta.dirname, "fixtures"),
        args: ["--with-nodejs-crypto-via", "direct"],
    });
}

test("node:crypto derives the keys Node does", async () => {
    const { result } = await invoke(await fixture(), "run", [], { grant: "crypto-kdf" });
    assert.equal(result, node.run());
});

test("node:crypto reports a derivation past the limits", async () => {
    const options = { grant: "crypto-kdf", limits: { "kdf.max_pbkdf2_work": 100 } };
    const wasm = await fixture();
    assert.equal((await invoke(wasm, "refusal", [100], options)).result, "");
    assert.equal((await invoke(wasm, "refusal", [101], options)).result, "ERR_OUT_OF_RANGE");
});

test("node:crypto refused reports Jco's unsupported code", async () => {
    const { result } = await invoke(await fixture(), "refusal", [1]);
    assert.equal(result, "ERR_JCO_UNSUPPORTED_NODE_API");
});
