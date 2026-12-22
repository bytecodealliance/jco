import { Buffer } from "node:buffer";
import { hkdfSync, pbkdf2Sync, scryptSync } from "node:crypto";

/** Derive a key with each function and return them in hexadecimal. */
export function run() {
    return [
        pbkdf2Sync("password", "salt", 1000, 32, "sha256"),
        Buffer.from(hkdfSync("sha512", "key", "salt", "info", 48)),
        scryptSync("password", "salt", 32, { N: 1024 }),
    ]
        .map((key) => key.toString("hex"))
        .join(" ");
}

/** The code of the error PBKDF2 throws, or an empty string if it derives a key. */
export function refusal(iterations) {
    try {
        pbkdf2Sync("password", "salt", iterations, 32, "sha256");
        return "";
    } catch (error) {
        return error.code ?? String(error);
    }
}
