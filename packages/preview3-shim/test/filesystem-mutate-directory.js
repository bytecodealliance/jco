import os from "node:os";
import path from "node:path";
import * as fs from "node:fs/promises";

import { describe, test, expect } from "vitest";

import {
  _addPreopen,
  createFilesystem,
  preopens,
} from "@bytecodealliance/preview3-shim/filesystem";
import { WASIShim } from "@bytecodealliance/preview3-shim/instantiation";

const ENFORCED = { enableMutateDirectory: true };
const READ_ONLY = { payload: { tag: "read-only" } };
const TIMESTAMP = { tag: "timestamp", val: { seconds: 1000n, nanoseconds: 0 } };

/** Contents of each of the two sibling directories, `a` and `b`, below the preopen */
const SIBLINGS = ["a", "b"];

/**
 * Create the host directory that a test's preopen maps to
 *
 * @returns {Promise<string>} Host path of the directory
 */
async function createHostDirectory() {
  const host = await fs.mkdtemp(path.join(os.tmpdir(), "preview3-mutate-directory-"));
  for (const sibling of SIBLINGS) {
    await fs.mkdir(path.join(host, sibling, "empty"), { recursive: true });
    await fs.writeFile(path.join(host, sibling, "file.txt"), "original");
  }
  return host;
}

/**
 * Run a test body with a preopen of its own
 *
 * @param {object | undefined} options Filesystem options, `undefined` for the defaults
 * @param {(fixture: { host: string, root: object }) => Promise<void>} body The test body
 * @returns {Promise<void>}
 */
async function withPreopen(options, body) {
  const host = await createHostDirectory();
  try {
    const filesystem = createFilesystem({ "/data": host }, options);
    const [[root]] = filesystem.preopens.getDirectories();
    await body({ host, root });
  } finally {
    await fs.rm(host, { recursive: true, force: true });
  }
}

/**
 * Open a directory below a descriptor
 *
 * @param {object} desc The descriptor to open from
 * @param {string} subpath Path of the directory, relative to the descriptor
 * @param {boolean} mutateDirectory Whether to request `mutate-directory`
 * @returns {Promise<object>} The directory's descriptor
 */
function openDirectory(desc, subpath, mutateDirectory) {
  return desc.openAt({}, subpath, { directory: true }, { read: true, mutateDirectory });
}

/**
 * Describe everything below a host directory that an operation could change
 *
 * @param {string} host Host path of the directory
 * @returns {Promise<string[]>} One line per entry, with its size and modification time
 */
async function snapshot(host) {
  const names = await fs.readdir(host, { recursive: true });
  const lines = [];
  for (const name of names.sort()) {
    const stats = await fs.lstat(path.join(host, name));
    lines.push(`${name} ${stats.isDirectory() ? "dir" : stats.size} ${stats.mtimeMs}`);
  }
  return lines;
}

/**
 * Every operation that `mutate-directory` gates, as a call on the directory
 * `dir`. Those that take a second directory are listed once per side, with
 * `other` as the directory on the other side
 */
const GATED_OPERATIONS = [
  ["createDirectoryAt", (dir) => dir.createDirectoryAt("new")],
  ["unlinkFileAt", (dir) => dir.unlinkFileAt("file.txt")],
  ["removeDirectoryAt", (dir) => dir.removeDirectoryAt("empty")],
  ["symlinkAt", (dir) => dir.symlinkAt("file.txt", "link")],
  ["setTimes", (dir) => dir.setTimes(TIMESTAMP, TIMESTAMP)],
  ["setTimesAt", (dir) => dir.setTimesAt({}, "file.txt", TIMESTAMP, TIMESTAMP)],
  ["renameAt within", (dir) => dir.renameAt("file.txt", dir, "renamed.txt")],
  ["renameAt as the source", (dir, other) => dir.renameAt("file.txt", other, "moved.txt")],
  ["renameAt as the destination", (dir, other) => other.renameAt("file.txt", dir, "moved.txt")],
  ["linkAt within", (dir) => dir.linkAt({}, "file.txt", dir, "linked.txt")],
  ["linkAt as the source", (dir, other) => dir.linkAt({}, "file.txt", other, "linked.txt")],
  ["linkAt as the destination", (dir, other) => other.linkAt({}, "file.txt", dir, "linked.txt")],
  ["openAt with create", (dir) => dir.openAt({}, "new.txt", { create: true }, { read: true })],
  ["openAt with truncate", (dir) => dir.openAt({}, "file.txt", { truncate: true }, { read: true })],
  ["openAt with write", (dir) => dir.openAt({}, "file.txt", {}, { write: true })],
  ["openAt of a directory with mutate-directory", (dir) => openDirectory(dir, "empty", true)],
  [
    "openAt of a file with mutate-directory",
    (dir) => dir.openAt({}, "file.txt", {}, { read: true, mutateDirectory: true }),
  ],
];

describe("mutate-directory enforced with enableMutateDirectory", () => {
  test.concurrent.each(GATED_OPERATIONS)(
    "a directory opened without the flag rejects %s",
    async (_name, operation) => {
      await withPreopen(ENFORCED, async ({ host, root }) => {
        const dir = await openDirectory(root, "a", false);
        const other = await openDirectory(root, "b", true);
        const before = await snapshot(host);

        await expect(operation(dir, other)).rejects.toMatchObject(READ_ONLY);

        expect(await snapshot(host)).toEqual(before);
      });
    },
  );

  test.concurrent.each(GATED_OPERATIONS)(
    "a directory opened with the flag allows %s",
    async (_name, operation) => {
      await withPreopen(ENFORCED, async ({ root }) => {
        const dir = await openDirectory(root, "a", true);
        const other = await openDirectory(root, "b", true);

        await expect(operation(dir, other)).resolves.not.toThrow();
      });
    },
  );

  test.concurrent("a preopen can be mutated", async () => {
    await withPreopen(ENFORCED, async ({ host, root }) => {
      expect(await root.getFlags()).toMatchObject({ read: true, mutateDirectory: true });

      await root.createDirectoryAt("a/new");

      expect((await fs.stat(path.join(host, "a/new"))).isDirectory()).toBe(true);
    });
  });

  test.concurrent("a read-only directory can still be read", async () => {
    await withPreopen(ENFORCED, async ({ root }) => {
      const dir = await openDirectory(root, "a", false);
      expect(await dir.getFlags()).toMatchObject({ read: true, mutateDirectory: false });

      expect((await dir.statAt({}, "file.txt")).size).toBe(8n);

      const file = await dir.openAt({}, "file.txt", {}, { read: true });
      const [stream, future] = file.readViaStream(0n);
      expect(new TextDecoder().decode(await stream.readAll())).toBe("original");
      await future.read();
    });
  });

  test.concurrent("nothing opened through a read-only directory can mutate", async () => {
    await withPreopen(ENFORCED, async ({ host, root }) => {
      const dir = await openDirectory(root, "a", false);
      const nested = await openDirectory(dir, "empty", false);
      const self = await openDirectory(dir, ".", false);

      await expect(nested.createDirectoryAt("new")).rejects.toMatchObject(READ_ONLY);
      await expect(self.createDirectoryAt("new")).rejects.toMatchObject(READ_ONLY);
      await expect(openDirectory(dir, ".", true)).rejects.toMatchObject(READ_ONLY);

      await expect(fs.readdir(path.join(host, "a/empty"))).resolves.toEqual([]);
    });
  });

  test.concurrent("changing the returned flags does not change the descriptor", async () => {
    await withPreopen(ENFORCED, async ({ root }) => {
      const dir = await openDirectory(root, "a", false);

      const flags = await dir.getFlags();
      flags.mutateDirectory = true;

      expect((await dir.getFlags()).mutateDirectory).toBe(false);
      await expect(dir.createDirectoryAt("new")).rejects.toMatchObject(READ_ONLY);
    });
  });

  test.concurrent("a file never carries the flag", async () => {
    await withPreopen(ENFORCED, async ({ root }) => {
      const dir = await openDirectory(root, "a", true);

      const file = await dir.openAt({}, "file.txt", {}, { write: true, mutateDirectory: true });

      expect(await file.getFlags()).toMatchObject({ write: true, mutateDirectory: false });
      await expect(file.createDirectoryAt("new")).rejects.toMatchObject({
        payload: { tag: "not-directory" },
      });
    });
  });

  test.concurrent("setTimes on a file requires write", async () => {
    await withPreopen(ENFORCED, async ({ host, root }) => {
      const readable = await root.openAt({}, "a/file.txt", {}, { read: true });
      const writable = await root.openAt({}, "b/file.txt", {}, { write: true });

      await expect(readable.setTimes(TIMESTAMP, TIMESTAMP)).rejects.toMatchObject(READ_ONLY);
      await writable.setTimes(TIMESTAMP, TIMESTAMP);

      expect((await fs.stat(path.join(host, "a/file.txt"))).mtimeMs).not.toBe(1_000_000);
      expect((await fs.stat(path.join(host, "b/file.txt"))).mtimeMs).toBe(1_000_000);
    });
  });
});

describe("mutate-directory not enforced by default", () => {
  test.concurrent.each(GATED_OPERATIONS)(
    "a directory opened without the flag allows %s",
    async (_name, operation) => {
      await withPreopen(undefined, async ({ root }) => {
        const dir = await openDirectory(root, "a", false);
        const other = await openDirectory(root, "b", false);

        await expect(operation(dir, other)).resolves.not.toThrow();
      });
    },
  );

  test.concurrent("every directory reports the flag and no file does", async () => {
    await withPreopen(undefined, async ({ root }) => {
      const dir = await openDirectory(root, "a", false);
      const file = await dir.openAt({}, "file.txt", {}, { write: true, mutateDirectory: true });

      expect((await root.getFlags()).mutateDirectory).toBe(true);
      expect((await dir.getFlags()).mutateDirectory).toBe(true);
      expect(await file.getFlags()).toMatchObject({ write: true, mutateDirectory: false });
    });
  });
});

describe("enableMutateDirectory option", () => {
  test.concurrent("applies to a preopen added with _addPreopen", async () => {
    const host = await createHostDirectory();
    const virtualPath = `/${path.basename(host)}`;
    const entries = preopens.getDirectories();
    try {
      _addPreopen(virtualPath, host, ENFORCED);
      const [root] = entries.find(([_desc, preopenPath]) => preopenPath === virtualPath);
      const dir = await openDirectory(root, "a", false);

      await expect(dir.createDirectoryAt("new")).rejects.toMatchObject(READ_ONLY);
    } finally {
      const index = entries.findIndex(([_desc, preopenPath]) => preopenPath === virtualPath);
      if (index !== -1) {
        entries.splice(index, 1);
      }
      await fs.rm(host, { recursive: true, force: true });
    }
  });

  test.concurrent.each([
    [undefined, true],
    [{ enableMutateDirectory: false }, true],
    [ENFORCED, false],
  ])("WASIShim passes nodeFilesystem %o to its preopens", async (nodeFilesystem, allowed) => {
    const host = await createHostDirectory();
    const shim = new WASIShim({ sandbox: { preopens: { "/data": host } }, nodeFilesystem });
    try {
      const [[root]] = shim.getImportObject()["wasi:filesystem/preopens"].getDirectories();
      const dir = await openDirectory(root, "a", false);

      const created = dir.createDirectoryAt("new");

      if (allowed) {
        await created;
      } else {
        await expect(created).rejects.toMatchObject(READ_ONLY);
      }
    } finally {
      await shim.shutdown();
      await fs.rm(host, { recursive: true, force: true });
    }
  });
});
