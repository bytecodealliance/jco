import os from "node:os";
import path from "node:path";
import process from "node:process";
import v8 from "node:v8";
import vm from "node:vm";
import * as fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

const { stream } = await import("@bytecodealliance/preview3-shim/stream");
const ADVICE_VALUES = ["normal", "sequential", "random", "will-need", "dont-need", "no-reuse"];

describe("Descriptor with os.tmpdir()", () => {
  let filesystem;
  let rootDescriptor;
  let tmpDir;
  let relBase;

  beforeAll(async () => {
    ({ filesystem } = await import("@bytecodealliance/preview3-shim"));

    const ROOT_PREOPEN = process.platform === "win32" ? "//" : "/";
    filesystem._addPreopen("/", ROOT_PREOPEN);

    [[rootDescriptor]] = filesystem.preopens.getDirectories();

    const base = os.tmpdir();
    tmpDir = await fs.mkdtemp(path.join(base, "preview3-test-"));

    const rootPath = path.parse(tmpDir).root;
    relBase = path.relative(rootPath, tmpDir).replaceAll(path.sep, "/");
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("read current test module contains UNIQUE STRING", async () => {
    // reuse the same rootDescriptor from beforeAll
    const subpath = fileURLToPath(import.meta.url).slice(1);
    const child = await rootDescriptor.openAt({}, subpath, {}, {});

    const [stream, future] = child.readViaStream(0n);
    const buf = await stream.readAll();
    const text = new TextDecoder().decode(buf);
    expect(text).toContain("UNIQUE STRING");

    await future.read();
    child[Symbol.dispose]?.();
  });

  test("advise accepts every WASI advice value", async () => {
    const subpath = fileURLToPath(import.meta.url).slice(1);
    const child = await rootDescriptor.openAt({}, subpath, {}, { read: true });

    for (const advice of ADVICE_VALUES) {
      await expect(child.advise(0n, 0n, advice)).resolves.toBeUndefined();
    }

    child[Symbol.dispose]?.();
  });

  test("writeViaStream <=> readViaStream round-trip", async () => {
    const sub = `${relBase}/file-write.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    const { tx, rx } = stream();
    await tx.write("Hello ");
    await tx.write("Preview3!");
    await tx.close();
    await child.writeViaStream(rx, 0);

    const [sr, fr] = child.readViaStream(0n);
    const buf = await sr.readAll();
    await fr.read();

    expect(new TextDecoder().decode(buf)).toBe("Hello Preview3!");

    child[Symbol.dispose]?.();
  });

  test("writeViaStream accepts non zero offsets", async () => {
    const sub = `${relBase}/file-write-offset.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    const { tx, rx } = stream();
    await tx.write("Hello, World!");
    await tx.close();
    await child.writeViaStream(rx, 5n);

    const [sr, fr] = child.readViaStream(0n);
    const buf = await sr.readAll();
    await fr.read();

    expect(buf).toEqual(Buffer.from("\0\0\0\0\0Hello, World!"));

    child[Symbol.dispose]?.();
  });

  test("readViaStream accepts non zero offsets", async () => {
    const sub = `${relBase}/file-read-offset.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    const { tx, rx } = stream();
    await tx.write("skip-read");
    await tx.close();
    await child.writeViaStream(rx, 5n);

    const [sr, fr] = child.readViaStream(5n);
    const buf = await sr.readAll();
    await fr.read();

    expect(new TextDecoder().decode(buf)).toBe("skip-read");

    child[Symbol.dispose]?.();
  });

  test("readViaStream reports invalid offsets through its future", async () => {
    const sub = `${relBase}/file-read-invalid-offset.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    const [sr, fr] = child.readViaStream(BigInt(Number.MAX_SAFE_INTEGER) + 1n);

    await expect(sr.readAll()).resolves.toEqual(Buffer.alloc(0));
    await expect(fr.read()).rejects.toMatchObject({
      payload: { tag: "invalid" },
    });

    child[Symbol.dispose]?.();
  });

  test("writeViaStream rejects read-only descriptors before consuming data", async () => {
    const sub = `${relBase}/file-read-only-write.txt`;
    const writable = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );
    writable[Symbol.dispose]?.();

    const readOnly = await rootDescriptor.openAt({}, sub, {}, { read: true });
    const reader = {
      read: vi.fn(async () => Uint8Array.of(1)),
    };

    await expect(readOnly.writeViaStream(reader, 0n)).rejects.toThrow();
    expect(reader.read).not.toHaveBeenCalled();

    readOnly[Symbol.dispose]?.();
  });

  test("appendViaStream <=> readViaStream round-trip", async () => {
    const sub = `${relBase}/file-append.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    {
      const { tx, rx } = stream();
      await tx.write("A");
      await tx.close();

      await child.writeViaStream(rx, 0);
    }

    {
      const { tx, rx } = stream();
      await tx.write("B");
      await tx.close();

      await child.appendViaStream(rx);
    }

    expect((await child.stat()).size).toBe(2n);

    const [sr, fr] = child.readViaStream(0n);
    const buf = await sr.readAll();
    await fr.read();

    expect(new TextDecoder().decode(buf)).toBe("AB");
    child[Symbol.dispose]?.();
  });

  test("createDirectoryAt => readDirectory => removeDirectoryAt", async () => {
    const dirDesc = await rootDescriptor.openAt({}, relBase, { directory: true }, { read: true });

    const readDir = async () => {
      const [stream, future] = dirDesc.readDirectory();
      const entries = [];
      let entry;
      while ((entry = await stream.read()) !== null) {
        entries.push(entry);
      }
      await future.read();
      return entries;
    };

    await dirDesc.createDirectoryAt("subdir");

    const entriesAfterCreate = await readDir();
    expect(entriesAfterCreate.some((e) => e.name === "subdir")).toBe(true);

    await dirDesc.removeDirectoryAt("subdir");

    const entriesAfterRemove = await readDir();
    expect(entriesAfterRemove.some((e) => e.name === "subdir")).toBe(false);

    dirDesc[Symbol.dispose]?.();
  });

  test("readDirectory works on preopen descriptors", async () => {
    const entryName = "preopen-entry.txt";
    await fs.writeFile(path.join(tmpDir, entryName), "");

    const virtualPath = `/preview3-test-${path.basename(tmpDir)}`;
    filesystem._addPreopen(virtualPath, tmpDir);
    const [preopen] = filesystem.preopens
      .getDirectories()
      .find(([_desc, path]) => path === virtualPath);

    const [stream, future] = preopen.readDirectory();
    const entries = [];
    let entry;
    while ((entry = await stream.read()) !== null) {
      entries.push(entry);
    }
    await future.read();

    expect(entries.some((e) => e.name === entryName)).toBe(true);
  });

  test("preopen descriptors expose directory mutation flags", async () => {
    const virtualPath = `/preview3-test-flags-${path.basename(tmpDir)}`;
    filesystem._addPreopen(virtualPath, tmpDir);
    const [preopen] = filesystem.preopens
      .getDirectories()
      .find(([_desc, path]) => path === virtualPath);

    await expect(preopen.getFlags()).resolves.toMatchObject({
      read: true,
      mutateDirectory: true,
    });
  });

  test("openAt reports effective descriptor flags", async () => {
    const defaultSub = `${relBase}/flags-default.txt`;
    await fs.writeFile(path.join(tmpDir, "flags-default.txt"), "");
    const defaultDesc = await rootDescriptor.openAt({}, defaultSub, {}, {});
    await expect(defaultDesc.getFlags()).resolves.toMatchObject({
      read: true,
      write: false,
    });
    defaultDesc[Symbol.dispose]?.();

    const createDefaultSub = `${relBase}/flags-create-default.txt`;
    const createDefaultDesc = await rootDescriptor.openAt(
      {},
      createDefaultSub,
      { create: true, exclusive: true },
      {},
    );
    await expect(createDefaultDesc.getFlags()).resolves.toMatchObject({
      read: true,
      write: true,
    });
    createDefaultDesc[Symbol.dispose]?.();

    const createReadSub = `${relBase}/flags-create-read.txt`;
    const createReadDesc = await rootDescriptor.openAt(
      {},
      createReadSub,
      { create: true, exclusive: true },
      { read: true },
    );
    await expect(createReadDesc.getFlags()).resolves.toMatchObject({
      read: true,
      write: true,
    });
    createReadDesc[Symbol.dispose]?.();

    const createWriteSub = `${relBase}/flags-create-write.txt`;
    const createWriteDesc = await rootDescriptor.openAt(
      {},
      createWriteSub,
      { create: true, exclusive: true },
      { write: true },
    );
    await expect(createWriteDesc.getFlags()).resolves.toMatchObject({
      read: false,
      write: true,
    });
    createWriteDesc[Symbol.dispose]?.();
  });

  test("empty relative paths reject with no-entry", async () => {
    const dirDesc = await rootDescriptor.openAt(
      {},
      relBase,
      { directory: true },
      { read: true, mutateDirectory: true },
    );

    await expect(dirDesc.openAt({}, "", {}, { read: true })).rejects.toMatchObject({
      payload: { tag: "no-entry" },
    });
    await expect(dirDesc.createDirectoryAt("")).rejects.toMatchObject({
      payload: { tag: "no-entry" },
    });
    await expect(dirDesc.unlinkFileAt("")).rejects.toMatchObject({
      payload: { tag: "no-entry" },
    });
    await expect(dirDesc.linkAt({}, "", dirDesc, "x")).rejects.toMatchObject({
      payload: { tag: "no-entry" },
    });

    dirDesc[Symbol.dispose]?.();
  });

  test("path operations reject symlink escapes from preopen", async () => {
    const dirDesc = await rootDescriptor.openAt(
      {},
      relBase,
      { directory: true },
      { read: true, mutateDirectory: true },
    );

    await dirDesc.symlinkAt("..", "parent.cleanup");

    await expect(dirDesc.createDirectoryAt("parent.cleanup/out")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
    await expect(dirDesc.statAt({ symlinkFollow: true }, "parent.cleanup")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
    await expect(dirDesc.linkAt({}, "parent.cleanup/out", dirDesc, "x")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
    await expect(dirDesc.renameAt("a.txt", dirDesc, "parent.cleanup/out")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
    await expect(dirDesc.unlinkFileAt("parent.cleanup/out")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });

    await fs.unlink(path.join(tmpDir, "parent.cleanup"));
    dirDesc[Symbol.dispose]?.();
  });

  test("normalizes paths before checking symlink confinement", async () => {
    const dirDesc = await rootDescriptor.openAt(
      {},
      relBase,
      { directory: true },
      { read: true, mutateDirectory: true },
    );
    const outside = await fs.mkdtemp(`${tmpDir}-outside-`);

    try {
      await fs.writeFile(path.join(outside, "secret.txt"), "outside");
      await dirDesc.symlinkAt(`../${path.basename(outside)}`, "escape.cleanup");

      const escapedPath = "missing/../escape.cleanup/secret.txt";
      await expect(
        dirDesc.openAt({ symlinkFollow: true }, escapedPath, {}, { read: true }),
      ).rejects.toMatchObject({ payload: { tag: "not-permitted" } });
      await expect(dirDesc.statAt({ symlinkFollow: true }, escapedPath)).rejects.toMatchObject({
        payload: { tag: "not-permitted" },
      });
      await expect(
        dirDesc.createDirectoryAt("missing/../escape.cleanup/created"),
      ).rejects.toMatchObject({ payload: { tag: "not-permitted" } });
      await expect(fs.stat(path.join(outside, "created"))).rejects.toMatchObject({
        code: "ENOENT",
      });

      await dirDesc.createDirectoryAt("inside");
      await fs.writeFile(path.join(tmpDir, "inside", "allowed.txt"), "inside");
      await dirDesc.symlinkAt("inside", "inside.cleanup");
      const allowed = await dirDesc.openAt(
        { symlinkFollow: true },
        "missing/../inside.cleanup/allowed.txt",
        {},
        { read: true },
      );
      allowed[Symbol.dispose]?.();
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
      await fs.rm(path.join(tmpDir, "escape.cleanup"), { force: true });
      await fs.rm(path.join(tmpDir, "inside.cleanup"), { force: true });
      dirDesc[Symbol.dispose]?.();
    }
  });

  test("path operations reject non-directory base descriptors", async () => {
    const sub = `${relBase}/not-dir-base.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    await expect(child.statAt({}, ".")).rejects.toMatchObject({
      payload: { tag: "not-directory" },
    });
    await expect(child.openAt({}, ".", {}, { read: true })).rejects.toMatchObject({
      payload: { tag: "not-directory" },
    });

    child[Symbol.dispose]?.();
  });

  test("removeDirectoryAt rejects current directory", async () => {
    const dirDesc = await rootDescriptor.openAt(
      {},
      relBase,
      { directory: true },
      { read: true, mutateDirectory: true },
    );

    await expect(dirDesc.removeDirectoryAt(".")).rejects.toMatchObject({
      payload: { tag: "invalid" },
    });

    dirDesc[Symbol.dispose]?.();
  });

  test("isSameObject & metadataHash vs metadataHashAt", async () => {
    const sub = `${relBase}/file3.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );

    expect(await child.isSameObject(child)).toBe(true);
    const h1 = await child.metadataHash();

    const h2 = await rootDescriptor.metadataHashAt({ symlinkFollow: true }, sub);

    expect(h2.lower).toBe(h1.lower);
    child[Symbol.dispose]?.();
  });

  test("stat returns correct timestamp fields seconds and nanoseconds", async () => {
    const statSub = `${relBase}/stat-test.txt`;
    const statDesc = await rootDescriptor.openAt(
      {},
      statSub,
      { create: true },
      { read: true, write: true },
    );

    const { tx, rx } = stream();
    await tx.write("x");
    await tx.close();
    await statDesc.writeViaStream(rx, 0);

    const statInfo = await statDesc.stat();
    expect(typeof statInfo.size).toBe("bigint");
    expect(typeof statInfo.dataAccessTimestamp.seconds).toBe("bigint");
    expect(typeof statInfo.dataAccessTimestamp.nanoseconds).toBe("number");
    expect(statInfo.dataAccessTimestamp.nanoseconds).toBeLessThan(1_000_000_000);

    statDesc[Symbol.dispose]?.();
  });

  test("statAt returns correct stats and respects symlinkFollow", async () => {
    const fileSub = `${relBase}/statat-file.txt`;
    const child = await rootDescriptor.openAt(
      {},
      fileSub,
      { create: true },
      { read: true, write: true },
    );

    const { tx, rx } = stream();
    await tx.write("x");
    await tx.close();
    await child.writeViaStream(rx, 0);

    const stats1 = await rootDescriptor.statAt({ symlinkFollow: false }, fileSub);

    expect(stats1.type).toEqual({ tag: "regular-file" });
    expect(typeof stats1.size).toBe("bigint");
    expect(typeof stats1.dataAccessTimestamp.seconds).toBe("bigint");
    expect(typeof stats1.dataAccessTimestamp.nanoseconds).toBe("number");
    child[Symbol.dispose]?.();

    const realPath = path.join(tmpDir, "statat-file.txt");
    const linkSub = `${relBase}/statat-link.txt`;
    const linkPath = path.join(tmpDir, "statat-link.txt");
    await fs.symlink(realPath, linkPath);

    const stats2 = await rootDescriptor.statAt({ symlinkFollow: false }, linkSub);
    expect(stats2.type).toEqual({ tag: "symbolic-link" });

    const stats3 = await rootDescriptor.statAt({ symlinkFollow: true }, linkSub);
    expect(stats3.type).toEqual({ tag: "regular-file" });
  });
});

describe("Descriptor#setTimes and #setTimesAt", () => {
  let filesystem;
  let rootDescriptor;
  let tmpDir;
  let relBase;

  beforeAll(async () => {
    ({ filesystem } = await import("@bytecodealliance/preview3-shim"));

    const ROOT_PREOPEN = process.platform === "win32" ? "//" : "/";
    filesystem._addPreopen("/", ROOT_PREOPEN);

    [[rootDescriptor]] = filesystem.preopens.getDirectories();

    const base = os.tmpdir();
    tmpDir = await fs.mkdtemp(path.join(base, "preview3-test-"));

    const rootPath = path.parse(tmpDir).root;
    relBase = path.relative(rootPath, tmpDir).replaceAll(path.sep, "/");

    const subDir = `${relBase}/time-test-dir`;
    await rootDescriptor.createDirectoryAt(subDir);
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function datetimeToNumber({ seconds, nanoseconds }) {
    return Number(seconds) + nanoseconds / 1e9;
  }

  test("setTimes: timestamp and no-change variants", async () => {
    const sub = `${relBase}/times-fake-tsnc.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );
    const { tx, rx } = stream();
    await tx.write("A");
    await tx.close();
    await child.writeViaStream(rx, 0);

    const before = await child.stat();

    // timestamp variant
    await child.setTimes(
      { tag: "timestamp", val: before.dataAccessTimestamp },
      { tag: "timestamp", val: before.dataModificationTimestamp },
    );
    const afterTs = await child.stat();

    expect(afterTs.dataAccessTimestamp.seconds).toBe(before.dataAccessTimestamp.seconds);
    expect(datetimeToNumber(afterTs.dataAccessTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataAccessTimestamp),
      3,
    );
    expect(afterTs.dataModificationTimestamp.seconds).toBe(
      before.dataModificationTimestamp.seconds,
    );
    expect(datetimeToNumber(afterTs.dataModificationTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataModificationTimestamp),
      3,
    );

    // no-change variant
    await child.setTimes({ tag: "no-change" }, { tag: "no-change" });
    const afterNc = await child.stat();

    expect(afterNc.dataAccessTimestamp.seconds).toBe(before.dataAccessTimestamp.seconds);
    expect(datetimeToNumber(afterNc.dataAccessTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataAccessTimestamp),
      3,
    );
    expect(afterNc.dataModificationTimestamp.seconds).toBe(
      before.dataModificationTimestamp.seconds,
    );
    expect(datetimeToNumber(afterNc.dataModificationTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataModificationTimestamp),
      3,
    );

    child[Symbol.dispose]?.();
  });

  test("setTimes: now variant advances time", async () => {
    const sub = `${relBase}/times-fake-now.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );
    const { tx, rx } = stream();
    await tx.write("B");
    await tx.close();
    await child.writeViaStream(rx, 0);

    const before = await child.stat();
    vi.advanceTimersByTime(5000);

    await child.setTimes({ tag: "now" }, { tag: "now" });
    const after = await child.stat();

    expect(after.dataAccessTimestamp.seconds).toBeGreaterThan(before.dataAccessTimestamp.seconds);
    expect(after.dataModificationTimestamp.seconds).toBeGreaterThan(
      before.dataModificationTimestamp.seconds,
    );

    child[Symbol.dispose]?.();
  });

  test("setTimesAt: timestamp and no-change variants", async () => {
    const sub = `${relBase}/timesat-fake-tsnc.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );
    const { tx, rx } = stream();
    await tx.write("C");
    await tx.close();
    await child.writeViaStream(rx, 0);

    const before = await rootDescriptor.statAt({ symlinkFollow: true }, sub);

    await rootDescriptor.setTimesAt(
      { symlinkFollow: true },
      sub,
      { tag: "timestamp", val: before.dataAccessTimestamp },
      { tag: "timestamp", val: before.dataModificationTimestamp },
    );
    const afterTs = await rootDescriptor.statAt({ symlinkFollow: true }, sub);
    expect(afterTs.dataAccessTimestamp.seconds).toBe(before.dataAccessTimestamp.seconds);
    expect(datetimeToNumber(afterTs.dataAccessTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataAccessTimestamp),
      3,
    );
    expect(afterTs.dataModificationTimestamp.seconds).toBe(
      before.dataModificationTimestamp.seconds,
    );
    expect(datetimeToNumber(afterTs.dataModificationTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataModificationTimestamp),
      3,
    );

    await rootDescriptor.setTimesAt(
      { symlinkFollow: true },
      sub,
      { tag: "no-change" },
      { tag: "no-change" },
    );
    const afterNc = await rootDescriptor.statAt({ symlinkFollow: true }, sub);
    expect(afterNc.dataAccessTimestamp.seconds).toBe(before.dataAccessTimestamp.seconds);
    expect(datetimeToNumber(afterNc.dataAccessTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataAccessTimestamp),
      3,
    );
    expect(afterNc.dataModificationTimestamp.seconds).toBe(
      before.dataModificationTimestamp.seconds,
    );
    expect(datetimeToNumber(afterNc.dataModificationTimestamp)).toBeCloseTo(
      datetimeToNumber(before.dataModificationTimestamp),
      3,
    );

    child[Symbol.dispose]?.();
  });

  test("setTimesAt: now variant advances time", async () => {
    const sub = `${relBase}/timesat-fake-now.txt`;
    const child = await rootDescriptor.openAt(
      {},
      sub,
      { create: true },
      { read: true, write: true },
    );
    const { tx, rx } = stream();
    await tx.write("D");
    await tx.close();
    await child.writeViaStream(rx, 0);

    const before = await rootDescriptor.statAt({ symlinkFollow: true }, sub);
    vi.advanceTimersByTime(3000);

    await rootDescriptor.setTimesAt({ symlinkFollow: true }, sub, { tag: "now" }, { tag: "now" });
    const after = await rootDescriptor.statAt({ symlinkFollow: true }, sub);
    expect(after.dataAccessTimestamp.seconds).toBeGreaterThan(before.dataAccessTimestamp.seconds);
    expect(after.dataModificationTimestamp.seconds).toBeGreaterThan(
      before.dataModificationTimestamp.seconds,
    );

    child[Symbol.dispose]?.();
  });

  test("setTimes on directory preserves & advances correct timestamps", async () => {
    const dirSub = `${relBase}/time-test-dir`;
    const dirDesc = await rootDescriptor.openAt({}, dirSub, { directory: true }, { read: true });

    const before = await dirDesc.stat();

    vi.advanceTimersByTime(2000);
    await dirDesc.setTimes({ tag: "now" }, { tag: "now" });

    const afterNow = await dirDesc.stat();

    // Check that timestamps have advanced
    expect(afterNow.dataAccessTimestamp.seconds).toBeGreaterThan(
      before.dataAccessTimestamp.seconds,
    );
    expect(afterNow.dataModificationTimestamp.seconds).toBeGreaterThan(
      before.dataModificationTimestamp.seconds,
    );

    await dirDesc.setTimes(
      { tag: "timestamp", val: afterNow.dataAccessTimestamp },
      { tag: "timestamp", val: afterNow.dataModificationTimestamp },
    );
    const afterTs = await dirDesc.stat();
    expect(datetimeToNumber(afterTs.dataAccessTimestamp)).toBeCloseTo(
      datetimeToNumber(afterNow.dataAccessTimestamp),
      3,
    );

    dirDesc[Symbol.dispose]?.();
  });

  test("setTimesAt on directory advances timestamps", async () => {
    const dirSub = `${relBase}/time-test-dir`;
    const beforeAt = await rootDescriptor.statAt({ symlinkFollow: true }, dirSub);

    vi.advanceTimersByTime(3000);
    await rootDescriptor.setTimesAt(
      { symlinkFollow: true },
      dirSub,
      { tag: "now" },
      { tag: "now" },
    );

    const afterAt = await rootDescriptor.statAt({ symlinkFollow: true }, dirSub);

    expect(afterAt.dataAccessTimestamp.seconds).toBeGreaterThan(
      beforeAt.dataAccessTimestamp.seconds,
    );
    expect(afterAt.dataModificationTimestamp.seconds).toBeGreaterThan(
      beforeAt.dataModificationTimestamp.seconds,
    );
  });
});

/**
 * Tests that each get their own temporary directory and a preopen for it
 *
 * Every test sets up what it needs, so the tests share no files and can run
 * concurrently. The directory and its preopen are removed after the test.
 */
const preopenTest = test.extend({
  // eslint-disable-next-line no-empty-pattern -- fixtures must destructure their first parameter
  tmpDir: async ({}, use) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "preview3-test-"));
    await use(tmpDir);
    await fs.rm(tmpDir, { recursive: true, force: true });
  },

  preopen: async ({ tmpDir }, use) => {
    const { filesystem } = await import("@bytecodealliance/preview3-shim");
    const virtualPath = `/${path.basename(tmpDir)}`;
    filesystem._addPreopen(virtualPath, tmpDir);
    const preopenEntries = filesystem.preopens.getDirectories();
    const entry = preopenEntries.find(([_desc, preopenPath]) => preopenPath === virtualPath);

    await use(entry[0]);

    // Later tests must not find a preopen for a directory that no longer exists
    preopenEntries.splice(preopenEntries.indexOf(entry), 1);
  },
});

/**
 * Report how a promise settles, or "pending" if it has not settled within `ms`
 *
 * @param {Promise<unknown>} promise The promise to observe
 * @param {number} ms How long to wait for it
 * @returns {Promise<"resolved" | "rejected" | "pending">}
 */
async function settlement(promise, ms) {
  let timer;
  const pending = new Promise((resolve) => {
    timer = setTimeout(() => resolve("pending"), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => "resolved",
        () => "rejected",
      ),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run a full garbage collection, or null where the engine does not allow
 * exposing one at runtime
 *
 * @type {(() => void) | null}
 */
const collectGarbage = (() => {
  try {
    v8.setFlagsFromString("--expose-gc");
    return vm.runInNewContext("gc");
  } catch {
    return null;
  }
})();

/**
 * Build file contents whose bytes differ between chunks and between files
 *
 * @param {number} length Number of bytes
 * @param {number} seed Value that distinguishes one file's contents from another's
 * @returns {Buffer}
 */
function patternedBytes(length, seed) {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = (seed * 31 + Math.floor(i / 4096) * 7 + i) % 256;
  }
  return bytes;
}

describe("Descriptor stream operations", () => {
  const CHUNK_BYTES = 64 * 1024;

  // A guest can drop a descriptor without awaiting a write it started, Rust's
  // `std::fs::write` does this once the stream has accepted the last bytes
  preopenTest.concurrent(
    "writeViaStream finishes after the descriptor is dropped",
    async ({ tmpDir, preopen }) => {
      const data = patternedBytes(4 * 1024 * 1024 + 7, 1);
      const file = await preopen.openAt(
        {},
        "dropped-write.bin",
        { create: true, truncate: true },
        { write: true },
      );

      async function* chunks() {
        for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
          yield data.subarray(offset, offset + CHUNK_BYTES);
        }
      }
      const write = file.writeViaStream(chunks(), 0n);
      file[Symbol.dispose]();

      await expect(write).resolves.toBeUndefined();
      const written = await fs.readFile(path.join(tmpDir, "dropped-write.bin"));
      expect(written.length).toBe(data.length);
      expect(written.equals(data)).toBe(true);
    },
  );

  preopenTest.concurrent(
    "appendViaStream finishes after the descriptor is dropped",
    async ({ tmpDir, preopen }) => {
      const prefix = Buffer.from("prefix:");
      const data = patternedBytes(4 * 1024 * 1024 + 7, 2);
      await fs.writeFile(path.join(tmpDir, "dropped-append.bin"), prefix);
      const file = await preopen.openAt({}, "dropped-append.bin", {}, { write: true });

      const { tx, rx } = stream();
      const append = file.appendViaStream(rx);
      file[Symbol.dispose]();
      for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
        await tx.write(data.subarray(offset, offset + CHUNK_BYTES));
      }
      await tx.close();

      await expect(append).resolves.toBeUndefined();
      const written = await fs.readFile(path.join(tmpDir, "dropped-append.bin"));
      expect(written.length).toBe(prefix.length + data.length);
      expect(written.equals(Buffer.concat([prefix, data]))).toBe(true);
    },
  );

  preopenTest.concurrent(
    "readViaStream finishes after the descriptor is dropped",
    async ({ tmpDir, preopen }) => {
      const data = patternedBytes(16 * CHUNK_BYTES + 7, 3);
      await fs.writeFile(path.join(tmpDir, "dropped-read.bin"), data);
      const file = await preopen.openAt({}, "dropped-read.bin", {}, { read: true });

      const [reader, future] = file.readViaStream(0n);
      file[Symbol.dispose]();

      const read = await reader.readAll();
      await expect(future.read()).resolves.toBeDefined();
      expect(read.length).toBe(data.length);
      expect(read.equals(data)).toBe(true);
    },
  );

  // Each append goes through its own descriptor, as when two guests share a log file
  preopenTest.concurrent(
    "concurrent appendViaStream operations do not overwrite each other",
    async ({ tmpDir, preopen }) => {
      const prefix = Buffer.from("prefix:");
      const filePath = path.join(tmpDir, "concurrent-append.bin");
      await fs.writeFile(filePath, prefix);

      const CHUNKS_PER_APPEND = 8;
      const appends = await Promise.all(
        [9, 10, 11].map(async (seed) => {
          const file = await preopen.openAt({}, "concurrent-append.bin", {}, { write: true });
          const { tx, rx } = stream();
          return { seed, file, tx, done: file.appendViaStream(rx) };
        }),
      );
      await Promise.all(
        appends.map(async ({ seed, tx }) => {
          for (let i = 0; i < CHUNKS_PER_APPEND; i++) {
            await tx.write(Buffer.alloc(CHUNK_BYTES, seed));
          }
          await tx.close();
        }),
      );
      for (const { file, done } of appends) {
        await expect(done).resolves.toBeUndefined();
        file[Symbol.dispose]();
      }

      // Chunks from different appends may interleave, but each one is intact
      const written = await fs.readFile(filePath);
      expect(written.length).toBe(prefix.length + appends.length * CHUNKS_PER_APPEND * CHUNK_BYTES);
      expect(written.subarray(0, prefix.length).equals(prefix)).toBe(true);
      const chunksBySeed = new Map();
      for (let offset = prefix.length; offset < written.length; offset += CHUNK_BYTES) {
        const chunk = written.subarray(offset, offset + CHUNK_BYTES);
        expect(chunk.every((byte) => byte === chunk[0])).toBe(true);
        chunksBySeed.set(chunk[0], (chunksBySeed.get(chunk[0]) ?? 0) + 1);
      }
      expect(chunksBySeed).toEqual(new Map(appends.map(({ seed }) => [seed, CHUNKS_PER_APPEND])));
    },
  );

  // A stream that is neither read to its end nor released would otherwise keep
  // the worker's read, and with it the file, open for the life of the process
  preopenTest
    .runIf(collectGarbage)
    .concurrent(
      "a readViaStream stream that is garbage collected ends the read",
      async ({ tmpDir, preopen }) => {
        await fs.writeFile(
          path.join(tmpDir, "abandoned-stream.bin"),
          patternedBytes(16 * CHUNK_BYTES, 12),
        );
        const file = await preopen.openAt({}, "abandoned-stream.bin", {}, { read: true });

        // Read one chunk in a separate function, so that nothing here refers to the stream
        const { future } = await (async () => {
          const [reader, readFuture] = file.readViaStream(0n);
          await reader.read();
          return { future: readFuture };
        })();
        file[Symbol.dispose]();

        const read = future.read();
        let outcome = "pending";
        for (let attempt = 0; attempt < 50 && outcome === "pending"; attempt++) {
          collectGarbage();
          outcome = await settlement(read, 100);
        }
        expect(outcome).toBe("resolved");
      },
    );

  // The filesystem worker hands each chunk to the reader's thread when the
  // reader pulls it, so a chunk cannot share its buffer with another read
  preopenTest.concurrent(
    "concurrent readViaStream operations each read their own file",
    async ({ tmpDir, preopen }) => {
      const files = [4, 5, 6, 7].map((seed) => ({
        name: `concurrent-read-${seed}.bin`,
        data: patternedBytes(4 * CHUNK_BYTES, seed),
      }));
      for (const { name, data } of files) {
        await fs.writeFile(path.join(tmpDir, name), data);
      }

      const descriptors = await Promise.all(
        files.map(({ name }) => preopen.openAt({}, name, {}, { read: true })),
      );
      const reads = descriptors.map((descriptor) => descriptor.readViaStream(0n));
      const contents = await Promise.all(reads.map(([reader]) => reader.readAll()));
      await Promise.all(reads.map(([, future]) => future.read()));

      for (const [index, { data }] of files.entries()) {
        expect(contents[index].length).toBe(data.length);
        expect(contents[index].equals(data), `contents of ${files[index].name}`).toBe(true);
      }
      for (const descriptor of descriptors) {
        descriptor[Symbol.dispose]();
      }
    },
  );

  // The worker reuses one buffer for the chunks of a read, which must not
  // change a chunk that the reader has not pulled yet
  preopenTest.concurrent(
    "readViaStream delivers intact chunks to a slow reader",
    async ({ tmpDir, preopen }) => {
      const data = patternedBytes(8 * CHUNK_BYTES + 7, 13);
      await fs.writeFile(path.join(tmpDir, "slow-read.bin"), data);
      const file = await preopen.openAt({}, "slow-read.bin", {}, { read: true });

      const [reader, future] = file.readViaStream(0n);
      const chunks = [];
      let chunk;
      while ((chunk = await reader.read()) !== null) {
        chunks.push(chunk);
        // Give the worker time to read ahead of this reader
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await future.read();
      file[Symbol.dispose]();

      const read = Buffer.concat(chunks);
      expect(read.length).toBe(data.length);
      expect(read.equals(data)).toBe(true);
    },
  );

  // Generated bindings read a host stream through its async iterator and call
  // `return()` on it when the guest drops the stream. Host code calls `close()`.
  // Both work with the async iterator protocol
  const READER_RELEASES = [
    ["the async iterator is returned", (reader) => reader[Symbol.asyncIterator]()],
    [
      "the reader is closed",
      (reader) => ({
        async next() {
          const value = await reader.read();
          return { value, done: value === null };
        },
        async return() {
          reader.close();
        },
      }),
    ],
  ];

  preopenTest.concurrent.for(READER_RELEASES)(
    "dropping a readViaStream stream ends the read when %s",
    async ([_name, iterate], { tmpDir, preopen }) => {
      await fs.writeFile(
        path.join(tmpDir, "dropped-stream.bin"),
        patternedBytes(16 * CHUNK_BYTES, 8),
      );
      const file = await preopen.openAt({}, "dropped-stream.bin", {}, { read: true });

      const [reader, future] = file.readViaStream(0n);
      const iterator = iterate(reader);
      await iterator.next();
      await iterator.return();

      // As in Wasmtime, a read that ends because its stream was dropped succeeds
      expect(await settlement(future.read(), 5_000)).toBe("resolved");
      file[Symbol.dispose]();
    },
  );

  preopenTest.concurrent.for(READER_RELEASES)(
    "dropping a readDirectory stream ends the listing when %s",
    async ([_name, iterate], { tmpDir, preopen }) => {
      // Enough entries that the worker is still listing when the stream is dropped
      const listingPath = path.join(tmpDir, "dropped-listing");
      await fs.mkdir(listingPath);
      for (let i = 0; i < 32; i++) {
        await fs.writeFile(path.join(listingPath, `entry-${i}.txt`), "");
      }
      const directory = await preopen.openAt(
        {},
        "dropped-listing",
        { directory: true },
        { read: true },
      );

      const [reader, future] = directory.readDirectory();
      const iterator = iterate(reader);
      await expect(iterator.next()).resolves.toMatchObject({
        value: { type: { tag: "regular-file" } },
      });
      await iterator.return();

      // As in Wasmtime, a listing that ends because its stream was dropped succeeds
      expect(await settlement(future.read(), 5_000)).toBe("resolved");
      directory[Symbol.dispose]();
    },
  );
});

describe("Descriptor path operations on a symlink that leads outside the directory", () => {
  // Each test gets its own `dir/outside.txt` and a descriptor for `dir/sub`, which
  // contains a fresh `loop -> ..` that leads from `sub` to its parent
  const symlinkTest = preopenTest.extend({
    sub: async ({ tmpDir, preopen }, use) => {
      await fs.mkdir(path.join(tmpDir, "dir/sub"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dir/outside.txt"), "outside");
      await fs.symlink("..", path.join(tmpDir, "dir/sub/loop"));
      const sub = await preopen.openAt(
        { symlinkFollow: true },
        "dir/sub",
        { directory: true },
        {
          read: true,
          mutateDirectory: true,
        },
      );

      await use(sub);

      sub[Symbol.dispose]();
    },
  });

  symlinkTest.concurrent(
    "statAt without symlink-follow returns the symlink's own metadata",
    async ({ sub }) => {
      const stat = await sub.statAt({ symlinkFollow: false }, "loop");
      expect(stat.type).toEqual({ tag: "symbolic-link" });
    },
  );

  symlinkTest.concurrent(
    "metadataHashAt without symlink-follow hashes the symlink itself",
    async ({ tmpDir, sub }) => {
      const linkStat = await fs.lstat(path.join(tmpDir, "dir/sub/loop"), { bigint: true });
      const hash = await sub.metadataHashAt({ symlinkFollow: false }, "loop");
      expect(hash.lower).toBe(linkStat.ino);
    },
  );

  symlinkTest.concurrent("readlinkAt returns the symlink's relative target", async ({ sub }) => {
    await expect(sub.readlinkAt("loop")).resolves.toBe("..");
  });

  symlinkTest.concurrent("readlinkAt rejects an absolute target", async ({ tmpDir, sub }) => {
    const absoluteLink = path.join(tmpDir, "dir/sub/absolute");
    await fs.symlink(path.join(tmpDir, "dir/outside.txt"), absoluteLink);
    await expect(sub.readlinkAt("absolute")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
  });

  symlinkTest.concurrent(
    "setTimesAt without symlink-follow updates only the symlink",
    async ({ tmpDir, sub }) => {
      const linkPath = path.join(tmpDir, "dir/sub/loop");
      await fs.lutimes(linkPath, 1_000, 2_000);
      const targetBefore = await fs.stat(path.join(tmpDir, "dir"));

      await sub.setTimesAt(
        { symlinkFollow: false },
        "loop",
        { tag: "no-change" },
        { tag: "timestamp", val: { seconds: 3_000n, nanoseconds: 0 } },
      );

      const linkAfter = await fs.lstat(linkPath);
      expect(Math.round(linkAfter.atimeMs / 1_000)).toBe(1_000);
      expect(Math.round(linkAfter.mtimeMs / 1_000)).toBe(3_000);
      const targetAfter = await fs.stat(path.join(tmpDir, "dir"));
      expect(targetAfter.mtimeMs).toBe(targetBefore.mtimeMs);
    },
  );

  symlinkTest.concurrent(
    "renameAt and unlinkFileAt act on the symlink itself",
    async ({ tmpDir, sub }) => {
      await sub.renameAt("loop", sub, "renamed-loop");
      await expect(fs.readlink(path.join(tmpDir, "dir/sub/renamed-loop"))).resolves.toBe("..");

      await sub.unlinkFileAt("renamed-loop");
      await expect(fs.lstat(path.join(tmpDir, "dir/sub/renamed-loop"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.readFile(path.join(tmpDir, "dir/outside.txt"), "utf8")).resolves.toBe(
        "outside",
      );
    },
  );

  symlinkTest.concurrent("operations that follow the symlink still reject it", async ({ sub }) => {
    await expect(sub.statAt({ symlinkFollow: true }, "loop")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
    await expect(sub.metadataHashAt({ symlinkFollow: true }, "loop")).rejects.toMatchObject({
      payload: { tag: "not-permitted" },
    });
    await expect(
      sub.openAt({ symlinkFollow: true }, "loop", { directory: true }, { read: true }),
    ).rejects.toMatchObject({ payload: { tag: "not-permitted" } });
  });

  symlinkTest.concurrent(
    "operations without symlink-follow still reject it before the final component",
    async ({ tmpDir, sub }) => {
      await expect(sub.statAt({ symlinkFollow: false }, "loop/outside.txt")).rejects.toMatchObject({
        payload: { tag: "not-permitted" },
      });
      await expect(sub.readlinkAt("loop/sub/loop")).rejects.toMatchObject({
        payload: { tag: "not-permitted" },
      });
      await expect(sub.unlinkFileAt("loop/outside.txt")).rejects.toMatchObject({
        payload: { tag: "not-permitted" },
      });
      await expect(fs.readFile(path.join(tmpDir, "dir/outside.txt"), "utf8")).resolves.toBe(
        "outside",
      );
    },
  );

  // With `O_NOFOLLOW` the open fails on the symlink itself, as it does in Wasmtime
  symlinkTest
    .skipIf(process.platform === "win32")
    .concurrent("openAt without symlink-follow reports the symlink as a loop", async ({ sub }) => {
      await expect(
        sub.openAt({ symlinkFollow: false }, "loop", {}, { read: true }),
      ).rejects.toMatchObject({ payload: { tag: "loop" } });
    });

  // Only Linux is known to link the symlink itself rather than its target
  symlinkTest
    .runIf(process.platform === "linux")
    .concurrent(
      "linkAt without symlink-follow links the symlink itself",
      async ({ tmpDir, sub }) => {
        await sub.linkAt({ symlinkFollow: false }, "loop", sub, "hard-link");
        await expect(fs.readlink(path.join(tmpDir, "dir/sub/hard-link"))).resolves.toBe("..");
      },
    );

  // `chain -> loop -> ..` only leads outside once the second symlink is followed
  symlinkTest.concurrent(
    "a symlink that leads outside through another symlink is rejected",
    async ({ tmpDir, sub }) => {
      await fs.symlink("loop", path.join(tmpDir, "dir/sub/chain"));

      await expect(
        sub.openAt({ symlinkFollow: true }, "chain/outside.txt", {}, { read: true }),
      ).rejects.toMatchObject({ payload: { tag: "not-permitted" } });
      await expect(sub.statAt({ symlinkFollow: true }, "chain")).rejects.toMatchObject({
        payload: { tag: "not-permitted" },
      });
      await expect(sub.statAt({ symlinkFollow: false }, "chain/outside.txt")).rejects.toMatchObject(
        {
          payload: { tag: "not-permitted" },
        },
      );
      await expect(sub.unlinkFileAt("chain/outside.txt")).rejects.toMatchObject({
        payload: { tag: "not-permitted" },
      });
      await expect(fs.readFile(path.join(tmpDir, "dir/outside.txt"), "utf8")).resolves.toBe(
        "outside",
      );
    },
  );

  symlinkTest.concurrent(
    "symlinks that stay inside the directory are followed",
    async ({ tmpDir, sub }) => {
      await fs.mkdir(path.join(tmpDir, "dir/sub/inner/nested"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "dir/sub/inner/inside.txt"), "inside");
      // `up -> nested/..` leaves `nested` but not the directory, and `via -> up` chains to it
      await fs.symlink("nested/..", path.join(tmpDir, "dir/sub/inner/up"));
      await fs.symlink("inner/up", path.join(tmpDir, "dir/sub/via"));

      const stat = await sub.statAt({ symlinkFollow: true }, "via/inside.txt");
      expect(stat.type).toEqual({ tag: "regular-file" });
    },
  );

  symlinkTest.concurrent("a symlink cycle is reported as a loop", async ({ tmpDir, sub }) => {
    await fs.symlink("cycle-b", path.join(tmpDir, "dir/sub/cycle-a"));
    await fs.symlink("cycle-a", path.join(tmpDir, "dir/sub/cycle-b"));

    await expect(sub.statAt({ symlinkFollow: true }, "cycle-a")).rejects.toMatchObject({
      payload: { tag: "loop" },
    });
  });
});

describe("Directory descriptors whose path is rearranged after they are opened", () => {
  const DENIED = { payload: { tag: "not-permitted" } };

  // Each test gets a preopen for `pre`, which contains `target.txt`, and a sibling
  // directory `outside` that no descriptor may reach
  const rearrangeTest = preopenTest.extend({
    preopen: async ({ tmpDir }, use) => {
      const { filesystem } = await import("@bytecodealliance/preview3-shim");
      await fs.mkdir(path.join(tmpDir, "pre"));
      await fs.writeFile(path.join(tmpDir, "pre/target.txt"), "target contents");
      await populate(path.join(tmpDir, "outside"));

      const virtualPath = `/${path.basename(tmpDir)}-pre`;
      filesystem._addPreopen(virtualPath, path.join(tmpDir, "pre"));
      const preopenEntries = filesystem.preopens.getDirectories();
      const entry = preopenEntries.find(([_desc, preopenPath]) => preopenPath === virtualPath);

      await use(entry[0]);

      preopenEntries.splice(preopenEntries.indexOf(entry), 1);
    },
  });

  /**
   * Create a directory with the entries the denied operations aim at
   *
   * @param {string} dir Host path of the directory to create
   * @returns {Promise<void>}
   */
  async function populate(dir) {
    await fs.mkdir(path.join(dir, "empty"), { recursive: true });
    await fs.writeFile(path.join(dir, "secret.txt"), "outside contents");
  }

  /**
   * Open a directory below a descriptor
   *
   * @param {object} desc The descriptor to open from
   * @param {string} subpath Path of the directory, relative to the descriptor
   * @param {object} [pathFlags] Path flags
   * @returns {Promise<object>} The directory's descriptor
   */
  function openDirectory(desc, subpath, pathFlags = {}) {
    return desc.openAt(
      pathFlags,
      subpath,
      { directory: true },
      { read: true, mutateDirectory: true },
    );
  }

  /**
   * Read the names of a directory's entries
   *
   * @param {object} desc The directory's descriptor
   * @returns {Promise<string[]>} The sorted entry names
   * @throws {FSError} If the directory cannot be read
   */
  async function entryNames(desc) {
    const [stream, future] = desc.readDirectory();
    const names = [];
    try {
      let entry;
      while ((entry = await stream.read()) !== null) {
        names.push(entry.name);
      }
    } catch {
      // The reason is reported by the future
    }
    await future.read();
    return names.sort();
  }

  /**
   * Assert that no path operation on a descriptor reaches the host filesystem
   *
   * @param {object} desc The descriptor whose path was rearranged
   * @param {object} preopen A working descriptor that contains `target.txt`
   * @returns {Promise<void>}
   */
  async function expectEveryPathOperationDenied(desc, preopen) {
    const denied = (operation) => expect(operation).rejects.toMatchObject(DENIED);
    const now = { tag: "now" };

    await denied(desc.openAt({}, "secret.txt", {}, { read: true }));
    await denied(desc.openAt({ symlinkFollow: true }, "secret.txt", {}, { read: true }));
    await denied(desc.openAt({}, "created.txt", { create: true }, { write: true }));
    await denied(openDirectory(desc, "."));
    await denied(entryNames(desc));
    await denied(desc.statAt({}, "secret.txt"));
    await denied(desc.metadataHashAt({}, "secret.txt"));
    await denied(desc.readlinkAt("secret.txt"));
    await denied(desc.createDirectoryAt("created-dir"));
    await denied(desc.setTimesAt({ symlinkFollow: true }, "secret.txt", now, now));
    await denied(desc.linkAt({}, "secret.txt", preopen, "linked.txt"));
    await denied(preopen.linkAt({}, "target.txt", desc, "linked.txt"));
    await denied(desc.renameAt("secret.txt", preopen, "renamed.txt"));
    await denied(preopen.renameAt("target.txt", desc, "renamed.txt"));
    await denied(desc.symlinkAt("secret.txt", "new-link.txt"));
    await denied(desc.unlinkFileAt("secret.txt"));
    await denied(desc.removeDirectoryAt("empty"));
  }

  /**
   * Assert that the denied operations changed neither their target nor the preopen
   *
   * @param {string} dir Host path of the directory the operations were aimed at
   * @param {string} preDir Host path of the preopen
   * @returns {Promise<void>}
   */
  async function expectUntouched(dir, preDir) {
    expect((await fs.readdir(dir)).sort()).toEqual(["empty", "secret.txt"]);
    expect(await fs.readFile(path.join(dir, "secret.txt"), "utf8")).toBe("outside contents");
    expect(await fs.readFile(path.join(preDir, "target.txt"), "utf8")).toBe("target contents");
    const preEntries = await fs.readdir(preDir);
    expect(preEntries).not.toContain("linked.txt");
    expect(preEntries).not.toContain("renamed.txt");
  }

  rearrangeTest.concurrent(
    "a directory replaced by a symlink that leads outside the preopen is rejected",
    async ({ tmpDir, preopen }) => {
      await preopen.createDirectoryAt("held");
      const held = await openDirectory(preopen, "held");

      await preopen.removeDirectoryAt("held");
      await preopen.symlinkAt("../outside", "held");

      await expectEveryPathOperationDenied(held, preopen);
      await expectUntouched(path.join(tmpDir, "outside"), path.join(tmpDir, "pre"));
      held[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "a directory below a parent replaced by a symlink that leads outside is rejected",
    async ({ tmpDir, preopen }) => {
      await populate(path.join(tmpDir, "outside/inner"));
      await fs.mkdir(path.join(tmpDir, "pre/outer/inner"), { recursive: true });
      const inner = await openDirectory(preopen, "outer/inner");

      await preopen.renameAt("outer", preopen, "moved");
      await preopen.symlinkAt("../outside", "outer");

      await expectEveryPathOperationDenied(inner, preopen);
      await expectUntouched(path.join(tmpDir, "outside/inner"), path.join(tmpDir, "pre"));
      inner[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "a directory replaced by a symlink to a sibling inside the preopen is rejected",
    async ({ tmpDir, preopen }) => {
      await populate(path.join(tmpDir, "pre/sibling"));
      await preopen.createDirectoryAt("held");
      const held = await openDirectory(preopen, "held");

      await preopen.removeDirectoryAt("held");
      await preopen.symlinkAt("sibling", "held");

      await expectEveryPathOperationDenied(held, preopen);
      await expectUntouched(path.join(tmpDir, "pre/sibling"), path.join(tmpDir, "pre"));
      held[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "a directory replaced by another directory is rejected",
    async ({ tmpDir, preopen }) => {
      await populate(path.join(tmpDir, "pre/sibling"));
      await preopen.createDirectoryAt("held");
      const held = await openDirectory(preopen, "held");

      await preopen.removeDirectoryAt("held");
      await preopen.renameAt("sibling", preopen, "held");

      await expectEveryPathOperationDenied(held, preopen);
      await expectUntouched(path.join(tmpDir, "pre/held"), path.join(tmpDir, "pre"));
      held[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "a directory opened through a symlink is rejected once the symlink leads elsewhere",
    async ({ tmpDir, preopen }) => {
      await preopen.createDirectoryAt("nested");
      await preopen.symlinkAt("nested", "alias");
      const viaAlias = await openDirectory(preopen, "alias", { symlinkFollow: true });
      await viaAlias.createDirectoryAt("before-change");

      await preopen.unlinkFileAt("alias");
      await preopen.symlinkAt("../outside", "alias");

      await expectEveryPathOperationDenied(viaAlias, preopen);
      await expectUntouched(path.join(tmpDir, "outside"), path.join(tmpDir, "pre"));
      viaAlias[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "a descriptor works again once its path leads back to its directory",
    async ({ tmpDir, preopen }) => {
      await preopen.createDirectoryAt("held");
      const held = await openDirectory(preopen, "held");

      await preopen.renameAt("held", preopen, "moved");
      await preopen.symlinkAt("../outside", "held");
      await expect(held.statAt({}, "secret.txt")).rejects.toMatchObject(DENIED);

      await preopen.unlinkFileAt("held");
      await preopen.renameAt("moved", preopen, "held");
      await held.createDirectoryAt("created-dir");
      expect((await fs.stat(path.join(tmpDir, "pre/held/created-dir"))).isDirectory()).toBe(true);
      held[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "descriptors opened through symlinks inside the preopen keep working",
    async ({ tmpDir, preopen }) => {
      await fs.mkdir(path.join(tmpDir, "pre/nested/deeper"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "pre/nested/child.txt"), "child contents");
      await fs.symlink("nested", path.join(tmpDir, "pre/alias"));
      await fs.symlink("../target.txt", path.join(tmpDir, "pre/nested/up.txt"));

      const viaAlias = await openDirectory(preopen, "alias", { symlinkFollow: true });
      const deeper = await openDirectory(preopen, "alias/deeper");

      // Unrelated changes elsewhere in the tree do not affect open descriptors
      await preopen.createDirectoryAt("unrelated");
      await preopen.symlinkAt("target.txt", "unrelated-link.txt");

      expect((await viaAlias.statAt({}, "child.txt")).type).toEqual({ tag: "regular-file" });
      expect((await viaAlias.statAt({}, "deeper")).type).toEqual({ tag: "directory" });
      expect(await viaAlias.readlinkAt("up.txt")).toBe("../target.txt");
      // A symlink's target may not climb above the descriptor it is resolved from
      await expect(viaAlias.statAt({ symlinkFollow: true }, "up.txt")).rejects.toMatchObject(
        DENIED,
      );
      expect(await entryNames(viaAlias)).toEqual(["child.txt", "deeper", "up.txt"]);
      expect(await entryNames(deeper)).toEqual([]);

      const child = await viaAlias.openAt({}, "child.txt", {}, { read: true });
      const [contents, done] = child.readViaStream(0n);
      expect(new TextDecoder().decode(await contents.readAll())).toBe("child contents");
      await done.read();
      child[Symbol.dispose]();

      await deeper.createDirectoryAt("created-dir");
      const created = await deeper.openAt({}, "created.txt", { create: true }, { write: true });
      created[Symbol.dispose]();
      expect((await fs.readdir(path.join(tmpDir, "pre/nested/deeper"))).sort()).toEqual([
        "created-dir",
        "created.txt",
      ]);

      viaAlias[Symbol.dispose]();
      deeper[Symbol.dispose]();
    },
  );

  rearrangeTest.concurrent(
    "descriptors below a preopen reached through a host symlink keep working",
    async ({ tmpDir }) => {
      const { filesystem } = await import("@bytecodealliance/preview3-shim");
      await fs.mkdir(path.join(tmpDir, "real/nested"), { recursive: true });
      await fs.writeFile(path.join(tmpDir, "real/nested/child.txt"), "child contents");
      await fs.symlink("real", path.join(tmpDir, "preopen-alias"));

      const virtualPath = `/${path.basename(tmpDir)}-alias`;
      filesystem._addPreopen(virtualPath, path.join(tmpDir, "preopen-alias"));
      const preopenEntries = filesystem.preopens.getDirectories();
      const entry = preopenEntries.find(([_desc, preopenPath]) => preopenPath === virtualPath);
      const aliasRoot = entry[0];

      try {
        expect(await entryNames(aliasRoot)).toEqual(["nested"]);
        expect((await aliasRoot.stat()).type).toEqual({ tag: "directory" });

        const nested = await openDirectory(aliasRoot, "nested");
        expect(await entryNames(nested)).toEqual(["child.txt"]);
        expect((await nested.statAt({}, "child.txt")).type).toEqual({ tag: "regular-file" });
        await nested.createDirectoryAt("created-dir");
        expect((await fs.stat(path.join(tmpDir, "real/nested/created-dir"))).isDirectory()).toBe(
          true,
        );
        nested[Symbol.dispose]();
      } finally {
        preopenEntries.splice(preopenEntries.indexOf(entry), 1);
      }
    },
  );
});

describe("Paths that name the directory of the descriptor itself", () => {
  // Node.js hands the host path to the kernel, so the shim has to refuse these
  const OWN_DIRECTORY_PATHS = [".", "./.", "./", "a/..", "a/../", ".\\.", "a\\..\\"];

  // What `unlinkFileAt` answers for a directory, which differs by host
  const UNLINK_DIRECTORY_ERROR =
    process.platform === "win32"
      ? "access"
      : process.platform === "darwin"
        ? "not-permitted"
        : "is-directory";

  // Each test gets a preopen for the empty directory `pre`, and a second preopen for `other`
  const ownDirectoryTest = preopenTest.extend({
    preopens: async ({ tmpDir }, use) => {
      const { createFilesystem } = await import("@bytecodealliance/preview3-shim/filesystem");
      await fs.mkdir(path.join(tmpDir, "pre"));
      await fs.mkdir(path.join(tmpDir, "other/replacement"), { recursive: true });
      await fs.mkdir(path.join(tmpDir, "outside"));
      await fs.writeFile(path.join(tmpDir, "other/file.txt"), "contents");

      const host = createFilesystem({
        "/pre": path.join(tmpDir, "pre"),
        "/other": path.join(tmpDir, "other"),
      });
      const [[pre], [other]] = host.preopens.getDirectories();

      await use({ pre, other });

      host.dispose();
    },
  });

  /**
   * Assert that no operation on a descriptor removes, moves or replaces its own directory
   *
   * @param {object} desc The directory's descriptor, the directory has to be empty
   * @param {string} dir Host path of the directory
   * @param {object} other A working descriptor that contains `replacement` and `file.txt`
   * @param {string} otherDir Host path of the directory of `other`
   * @returns {Promise<void>}
   */
  async function expectOwnDirectoryKept(desc, dir, other, otherDir) {
    const inode = (await fs.stat(dir)).ino;
    const code = (operation, tag) => expect(operation).rejects.toMatchObject({ payload: { tag } });

    for (const ownPath of OWN_DIRECTORY_PATHS) {
      await code(desc.removeDirectoryAt(ownPath), "invalid");
      await code(desc.renameAt(ownPath, other, "moved"), "invalid");
      await code(other.renameAt("replacement", desc, ownPath), "invalid");
      await code(other.renameAt("file.txt", desc, ownPath), "invalid");
      await code(desc.symlinkAt("../outside", ownPath), "exist");
      await code(desc.createDirectoryAt(ownPath), "exist");
      await code(other.linkAt({}, "file.txt", desc, ownPath), "exist");
      await code(desc.unlinkFileAt(ownPath), UNLINK_DIRECTORY_ERROR);
    }

    // An empty path names nothing
    await code(desc.removeDirectoryAt(""), "no-entry");
    await code(desc.renameAt("", other, "moved"), "no-entry");
    await code(other.renameAt("replacement", desc, ""), "no-entry");
    await code(desc.symlinkAt("../outside", ""), "no-entry");
    await code(desc.unlinkFileAt(""), "no-entry");

    expect((await fs.lstat(dir)).isDirectory()).toBe(true);
    expect((await fs.stat(dir)).ino).toBe(inode);
    expect((await fs.readdir(otherDir)).sort()).toEqual(["file.txt", "replacement"]);
  }

  ownDirectoryTest.concurrent(
    "no path removes, moves or replaces the directory of a preopen",
    async ({ tmpDir, preopens: { pre, other } }) => {
      await expectOwnDirectoryKept(
        pre,
        path.join(tmpDir, "pre"),
        other,
        path.join(tmpDir, "other"),
      );

      // The preopen is still the directory it was
      await pre.createDirectoryAt("created-dir");
      expect((await fs.stat(path.join(tmpDir, "pre/created-dir"))).isDirectory()).toBe(true);
    },
  );

  ownDirectoryTest.concurrent(
    "no path removes, moves or replaces the directory of an opened descriptor",
    async ({ tmpDir, preopens: { pre, other } }) => {
      await pre.createDirectoryAt("held");
      const held = await pre.openAt(
        {},
        "held",
        { directory: true },
        { read: true, mutateDirectory: true },
      );

      await expectOwnDirectoryKept(
        held,
        path.join(tmpDir, "pre/held"),
        other,
        path.join(tmpDir, "other"),
      );

      // The parent names the directory as an entry, and may remove it
      await pre.removeDirectoryAt("held");
      await expect(fs.stat(path.join(tmpDir, "pre/held"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      held[Symbol.dispose]();
    },
  );

  ownDirectoryTest.concurrent(
    "a symlink to the directory of a preopen does not remove or move it",
    async ({ tmpDir, preopens: { pre, other } }) => {
      await pre.symlinkAt(".", "self");

      for (const selfPath of ["self", "self/", "self/."]) {
        await expect(pre.removeDirectoryAt(selfPath)).rejects.toMatchObject({
          payload: { tag: "not-directory" },
        });
      }

      // The operation acts on the symlink, with or without a trailing slash
      await pre.renameAt("self/", other, "moved");
      expect((await fs.lstat(path.join(tmpDir, "other/moved"))).isSymbolicLink()).toBe(true);
      expect((await fs.lstat(path.join(tmpDir, "pre"))).isDirectory()).toBe(true);
    },
  );

  ownDirectoryTest
    .skipIf(process.platform === "win32")
    .concurrent(
      "a preopen whose directory was replaced by a symlink is rejected",
      async ({ tmpDir, preopens: { pre } }) => {
        await fs.writeFile(path.join(tmpDir, "outside/secret.txt"), "outside contents");
        expect((await pre.statAt({}, ".")).type).toEqual({ tag: "directory" });

        // Nothing in the shim allows this swap, another process could still make it
        await fs.rmdir(path.join(tmpDir, "pre"));
        await fs.symlink("outside", path.join(tmpDir, "pre"));

        const denied = (operation) =>
          expect(operation).rejects.toMatchObject({ payload: { tag: "not-permitted" } });
        await denied(pre.openAt({}, "secret.txt", {}, { read: true }));
        await denied(pre.openAt({}, "created.txt", { create: true }, { write: true }));
        await denied(pre.statAt({}, "secret.txt"));
        await denied(pre.createDirectoryAt("created-dir"));
        await denied(pre.unlinkFileAt("secret.txt"));
        expect(await fs.readdir(path.join(tmpDir, "outside"))).toEqual(["secret.txt"]);
      },
    );
});
