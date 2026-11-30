import { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { create, RealFSProvider } from "node:vfs";

export const run = {
    /** Read and write the same preopened file through all three filesystem APIs. */
    async run() {
        const fs = create(new RealFSProvider("/tmp"));
        fs.writeFileSync("/message", "from vfs");
        writeFileSync("/tmp/message", (await readFile("/tmp/message", "utf8")) + " and fs");
        if (fs.readFileSync("/message", "utf8") !== readFileSync("/tmp/message", "utf8")) {
            throw new Error("filesystem views disagree");
        }
    },
};
