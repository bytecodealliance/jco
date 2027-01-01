import * as crypto from "jco:wintertc/crypto@0.1.0";

import { failure, scenario } from "./scenario.js";

/** Run every operation on fixed inputs and return what each gave, as JSON. */
export function run() {
    return JSON.stringify(scenario(crypto));
}

/** The name of the error PBKDF2 fails with, or an empty string if it derives a key. */
export function refusal(iterations) {
    try {
        const password = crypto.importSecret(new Uint8Array(8), 0, false);
        crypto.pbkdf2Derive(password, "SHA-256", new Uint8Array(8), iterations, 256);
        return "";
    } catch (error) {
        return failure(error);
    }
}

/** Import `count` keys without giving any back, and return how many the host took. */
export function hoard(count) {
    const held = [];
    try {
        while (held.length < count) {
            held.push(crypto.importSecret(new Uint8Array(16), 0, false));
        }
    } catch {
        // The host holds no more.
    }
    return held.length;
}
