import { join } from "node:path";

import { expect, test } from "vitest";

// jco-std's Node.js host is the reference: what `jco run` gives the same component.
import * as node from "../../../../packages/jco-std/src/wintertc/host/node/crypto.ts";
import { scenario } from "./fixtures/web-crypto/scenario.js";
import { component, invoke } from "./lib.mjs";

/** Build the fixture, which calls `jco:wintertc/crypto` directly. */
function fixture() {
    return component("web-crypto", {
        fixtures: join(import.meta.dirname, "fixtures"),
        deps: { "jco-wintertc": join(import.meta.dirname, "../../wit/deps/jco-wintertc-0.1.0") },
    });
}

test("jco:wintertc/crypto gives what the Node.js host does", async () => {
    const { result } = await invoke(await fixture(), "run", [], { grant: "crypto" });
    const expected = scenario(node);
    expect(JSON.parse(result)).toEqual(expected);
});

test("jco:wintertc/crypto holds PBKDF2 to the key derivation limits", async () => {
    const options = { grant: "crypto", limits: { "kdf.max_pbkdf2_work": 100 } };
    const wasm = await fixture();
    expect((await invoke(wasm, "refusal", [100], options)).result).toBe("");
    expect((await invoke(wasm, "refusal", [101], options)).result).toBe("!OperationError");
});

test("jco:wintertc/crypto holds a bounded number of keys", async () => {
    const options = { grant: "crypto", limits: { "web_crypto.max_keys": 3 } };
    expect((await invoke(await fixture(), "hoard", [5], options)).result).toBe(3);
});

test("jco:wintertc/crypto refused is not supported", async () => {
    const { result } = await invoke(await fixture(), "refusal", [1]);
    expect(result).toBe("!NotSupportedError");
});
