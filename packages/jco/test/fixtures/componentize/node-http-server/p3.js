import { createCommand } from "@bytecodealliance/jco-std/wasi/0.3.x/node/24.x.x/command";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { types } from "node:ffi";
import { listening } from "jco-fixtures:node-http-command/driver";
import * as server from "./component.js";

export const run = createCommand(() => {
    if (!pathToFileURL("ready").href.endsWith("/ready")) {
        throw new Error("relative file URL did not use the P3 environment");
    }
    if (types.INT_32 !== "int32" || randomBytes(4).join(",") !== "4,3,2,1") {
        throw new Error("unexpected Node builtin result");
    }
    listening(server.start());
});

export async function stop() {
    server.stop();
}
