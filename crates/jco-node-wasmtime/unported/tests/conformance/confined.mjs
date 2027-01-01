// Not a port of a Jco test: Jco's fixtures, run the way a wasmCloud host runs them. Every other
// suite gives the guest the reach of the user running it; these confine it (`--confine-fs`,
// `--confine-net`) and check both halves of that: what is inside the sandbox still works as Jco
// expects, and what is outside is refused.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { test } from "vitest";

import { component, invoke } from "./lib.mjs";

const DIRECT = ["--backend", "starlingmonkey", "--with-nodejs-http-via", "direct"];

const fsFixture = () => component("node-fs", { args: ["--backend", "starlingmonkey"] });

/**
 * A host directory holding `mount/` (what the guest is given), `outside/` (what it is not) and
 * the link `mount/link -> outside`, removed when `work` is done.
 */
async function sandbox(work) {
    const root = await mkdtemp(join(tmpdir(), "jco-node-confined-"));
    try {
        const [mount, outside] = [join(root, "mount"), join(root, "outside")];
        await mkdir(mount);
        await mkdir(outside);
        await symlink(outside, join(mount, "link"), "dir");
        await work({ mount, outside });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

/** The guest trapped on an error it did not catch, which it reported with this code. */
function trappedWith(code) {
    return (error) => {
        assert.ok(error.trap, error.message);
        assert.match(error.stderr, code);
        return true;
    };
}

test("node:fs inside a mount, at the mount's guest path", async () => {
    const wasm = await fsFixture();
    await sandbox(async ({ mount }) => {
        const options = { grant: "fs", confineFs: true, dirs: [`${mount}::/data`] };
        const { result } = await invoke(wasm, "run", ["/data"], options);
        assert.deepEqual(result, {
            syncContents: "sync",
            callbackContents: "sync",
            promiseContents: "sync + promise",
            descriptorContents: "sync",
            isFile: true,
            entries: "message.txt",
        });
        // What the guest wrote under `/data` is in the mount, and nowhere else.
        assert.equal(await readFile(join(mount, "guest-fs/message.txt"), "utf8"), "sync + promise");
    });
});

// The fixture makes a directory under the path it is given before anything else, and does not
// catch the refusal.
for (const [reach, path] of [
    ["the host's name for a directory", ({ outside }) => outside],
    ["`..`", () => "/data/../outside"],
    ["a link planted in the mount", () => "/data/link"],
]) {
    test(`node:fs cannot leave its mount through ${reach}`, async () => {
        const wasm = await fsFixture();
        await sandbox(async (directories) => {
            const options = { grant: "fs", confineFs: true, dirs: [`${directories.mount}::/data`] };
            await assert.rejects(invoke(wasm, "run", [path(directories)], options), trappedWith(/EACCES: permission denied, mkdir/));
            assert.deepEqual(await readdir(directories.outside), []);
        });
    });
}

test("node:fs links, renames, descriptors and temporary directories inside a mount", async () => {
    // Jco's VFS fixture over real storage (see vfs.test.mjs), reached through a link in the mount.
    const wasm = await component("node-vfs", { variant: "direct", args: ["--backend", "starlingmonkey", "--with-nodejs-vfs-via", "direct"] });
    await sandbox(async ({ mount }) => {
        await mkdir(join(mount, "storage"));
        await symlink("storage", join(mount, "storage-alias"), "dir");
        const options = { grant: "fs", confineFs: true, dirs: [`${mount}::/data`] };
        const { result } = await invoke(wasm, "sync-filesystem", ["/data/storage-alias"], options);
        assert.deepEqual(JSON.parse(result), {
            sync: "hello world",
            bytes: "world",
            descriptorSize: 11,
            realpath: "/dir/sub/file",
            symlink: true,
            readlink: "sub/file",
            directoryEntry: "file",
            listing: ["hardlink", "link", "moved", "sub"],
            truncated: "Hello",
            temporary: true,
            missing: "ENOENT",
            removed: true,
        });
        assert.equal(await readFile(join(mount, "storage/placement.txt"), "utf8"), "vfs contents");
    });
});

test("node:sqlite writes a database inside a mount and none outside", async () => {
    const wasm = await component("node-sqlite", {
        entry: "source.js",
        wit: "source.wit",
        world: "test",
        args: ["--backend", "starlingmonkey"],
        variant: "starlingmonkey",
    });
    await sandbox(async ({ mount, outside }) => {
        // The mount is not where the guest sees it: SQLite is given the guest's name, and the
        // instance's VFS finds the host file behind it.
        const options = { grant: "sqlite", confineFs: true, cwd: "/data", dirs: [`${mount}::/data`] };
        for (const [name, file] of [
            ["/data/backup.db", "backup.db"],
            ["relative.db", "relative.db"],
            ["file:///data/uri.db?mode=rwc", "uri.db"],
        ]) {
            const inside = await invoke(wasm, "backup-test", [name], options);
            assert.ok(JSON.parse(inside.result).pages > 0, name);
            // A real database, where the mount is on the host.
            const copy = new DatabaseSync(join(mount, file), { readOnly: true });
            try {
                assert.deepEqual({ ...copy.prepare("SELECT value FROM backup_data").get() }, { value: 42 }, name);
            } finally {
                copy.close();
            }
        }
        assert.deepEqual(await readdir(mount), ["backup.db", "link", "relative.db", "uri.db"]);

        for (const path of [
            // The host's names mean nothing to the guest, inside the mount or outside it.
            join(outside, "backup.db"),
            join(mount, "escaped.db"),
            "/data/../outside/backup.db",
            "/data/link/backup.db",
            "../outside/backup.db",
            `file://${join(outside, "backup.db")}?mode=rwc`,
        ]) {
            await assert.rejects(invoke(wasm, "backup-test", [path], options), trappedWith(/unable to open database file/), path);
        }
        assert.deepEqual(await readdir(outside), []);
        assert.deepEqual(await readdir(mount), ["backup.db", "link", "relative.db", "uri.db"]);
    });
});

test("node:http cannot connect out of a confined network", async () => {
    const wasm = await component("node-http", { args: DIRECT, variant: "direct" });
    let requests = 0;
    const server = http.createServer((_request, response) => {
        requests++;
        response.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const options = { grant: "http", confineNet: true };
        // An address nothing allows (one reserved for documentation, so nothing is sent either
        // way), and this machine's loopback, which a workload's 127.0.0.1 never is.
        await assert.rejects(invoke(wasm, "run", ["http://192.0.2.1/"], options), trappedWith(/connect EACCES 192\.0\.2\.1:80/));
        const local = `http://127.0.0.1:${server.address().port}/`;
        await assert.rejects(invoke(wasm, "run", [local], options), trappedWith(/connect ECONNREFUSED 127\.0\.0\.1/));
        assert.equal(requests, 0);
    } finally {
        server.close();
    }
});

test("node:http cannot listen in a confined network", async () => {
    const wasm = await component("node-http-server", { args: DIRECT });
    await assert.rejects(invoke(wasm, "start", [], { grant: "http", confineNet: true }), trappedWith(/listen EACCES/));
});
