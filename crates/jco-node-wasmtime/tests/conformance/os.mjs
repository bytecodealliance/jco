// Jco: packages/jco/test/node/os.js, "componentizes and runs with the %s OS adapter".
import nativeOs from "node:os";

import { expect, test } from "vitest";

import { component, invoke } from "./lib.mjs";

// Served with or without the grant: `node:os` cannot be imported without them.
const constants = { eol: "\n", devNull: "/dev/null", invalidArgument: 22 };

/** What Node itself raises for the priority of a process that does not exist. */
function nativePriorityError() {
    try {
        nativeOs.getPriority(2147483647);
    } catch (error) {
        return { name: error.name, code: error.code, syscall: error.syscall, info: error.info };
    }
    throw new Error("the nonexistent PID should fail");
}

test("node:os reports the host's machine as Node does", async () => {
    const { result } = await invoke(await component("node-os"), "run", [false], { grant: "os" });
    const { parallelism, loadavg, uptime, ...report } = JSON.parse(result);
    const user = nativeOs.userInfo();
    expect(report).toEqual({
        ...constants,
        namespaceIdentity: true,
        arch: nativeOs.arch(),
        platform: nativeOs.platform(),
        username: user.username,
        homedir: user.homedir,
        type: nativeOs.type(),
        bufferedUsername: user.username,
        priorityError: nativePriorityError(),
    });
    expect(parallelism).toBeGreaterThan(0);
    expect(loadavg).toHaveLength(3);
    expect(loadavg.every(Number.isFinite)).toBe(true);
    expect(uptime).toBeGreaterThan(0);
});

test("node:os refused reports Jco's adapter-required code", async () => {
    const { result } = await invoke(await component("node-os"), "run", [true]);
    expect(JSON.parse(result)).toEqual({
        ...constants,
        errors: Array(6).fill({ name: "Error", code: "ERR_JCO_OS_ADAPTER_REQUIRED" }),
    });
});
