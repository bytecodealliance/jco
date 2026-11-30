import * as component from "./component.js";
import { createHttpHost } from "@bytecodealliance/jco-std/wasi/0.3.x/node/24.x.x/http/host/node";
import { createTimersHost } from "@bytecodealliance/jco-std/wasi/0.3.x/node/24.x.x/timers/host/node";

export const { Server, ClientRequest, Connection, request } = createHttpHost(() => component.httpCallbacks);
export const { schedule, cancel, setRef } = createTimersHost(() => component.timersCallbacks);

/** A short-read provider lets the guest verify every byte of the requested buffer. */
export function getRandomBytes(maxLen) {
    return Uint8Array.of(Number(maxLen));
}

export function getRandomU64() {
    throw new Error("unexpected random-u64 request");
}

/** Exercise the listening server on a later turn, after the command has returned. */
export function listening(port) {
    setTimeout(async () => {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/p3`, {
                method: "POST",
                body: "hello",
                signal: AbortSignal.timeout(5000),
            });
            console.log(await response.text());
        } finally {
            await component.stop();
        }
    }, 50);
}
