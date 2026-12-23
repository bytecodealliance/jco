import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createFilesystem } from "@bytecodealliance/preview2-shim/filesystem";
import { createFsCore } from "../../../../../../src/wasi/0.2.x/node/24.x.x/fs/core.js";
import {
  createWasiFsHost,
  createWasiVfs,
} from "../../../../../../src/wasi/0.2.x/node/26.x.x/vfs/wasi-filesystem.js";
import type { Descriptor } from "../../../../../../src/wasi/0.2.x/node/26.x.x/vfs/wasi-types.js";
import { withDirectory } from "../helpers/vfs.js";

for (const custom of [false, true]) {
  test(`WASI preopen storage with ${custom ? "custom resolver" : "longest-prefix default"}`, async () => {
    await withDirectory(async (root) => {
      await mkdir(join(root, "storage"));
      const filesystem = createFilesystem({ preopens: { "/data": root } });
      const preopens = {
        getDirectories: () =>
          filesystem.preopens.getDirectories() as unknown as [Descriptor, string][],
      };
      let resolved = 0;
      const vfs = createWasiVfs({
        preopens,
        ...(custom
          ? {
              resolveRoot: (
                _rootPath: string,
                entries: readonly (readonly [Descriptor, string])[],
              ) => {
                resolved++;
                return { descriptor: entries[0][0], directory: "storage" };
              },
            }
          : {}),
      });
      vfs.create().writeFileSync("/memory", "local");
      expect(resolved).toBe(0);
      const fs = vfs.create(new vfs.RealFSProvider(custom ? "/virtual" : "/data/storage"));
      fs.mkdirSync("/nested");
      fs.writeFileSync("/nested/file", "wasi");
      fs.appendFileSync("/nested/file", "+append");
      expect(fs.readFileSync("/nested/file", "utf8")).toBe("wasi+append");
      expect(await readFile(join(root, "storage", "nested", "file"), "utf8")).toBe("wasi+append");
      fs.symlinkSync("file", "/nested/link");
      expect(fs.realpathSync("/nested/link")).toBe("/nested/file");
      expect(fs.readdirSync("/nested").sort()).toEqual(["file", "link"]);
      await fs.promises.rm("/nested", { recursive: true });
      expect(fs.existsSync("/nested")).toBe(false);
      expect(resolved).toBe(custom ? 1 : 0);
    });
  });
}

function openData(root: string) {
  const filesystem = createFilesystem({ preopens: { "/data": root, "/alias": root } });
  const preopens = {
    getDirectories: () => filesystem.preopens.getDirectories() as unknown as [Descriptor, string][],
  };
  return { preopens, core: createFsCore(createWasiFsHost(preopens, () => "/data")) };
}

test("chmod validates its target and chown is unsupported", async () => {
  await withDirectory(async (root) => {
    const { preopens, core } = openData(root);
    const vfs = createWasiVfs({ preopens });
    const fs = vfs.create(new vfs.RealFSProvider("/data"));
    const unsupported = expect.objectContaining({ code: "ERR_JCO_UNSUPPORTED_NODE_API" });

    fs.writeFileSync("/file", "x");
    const { mode } = fs.statSync("/file");
    fs.chmodSync("/file", 0o600);
    await fs.promises.chmod("/file", 0o600);
    expect(fs.statSync("/file").mode).toBe(mode);
    expect(() => fs.chmodSync("/missing", 0o600)).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
    expect(() => fs.chownSync("/file", 1, 1)).toThrow(unsupported);
    expect(() => fs.lchownSync("/file", 1, 1)).toThrow(unsupported);

    const fd = core.openSync("/data/file", "r");
    try {
      core.fchmodSync(fd, 0o600);
      expect(() => core.fchownSync(fd, 1, 1)).toThrow(unsupported);
    } finally {
      core.closeSync(fd);
    }
    expect(() => core.fchmodSync(fd, 0o600)).toThrow(expect.objectContaining({ code: "EBADF" }));
  });
});

test("dev and ino match for every path to one file", async () => {
  await withDirectory(async (root) => {
    const { core } = openData(root);
    const id = (path: string) => {
      const { dev, ino } = core.statSync(path, { bigint: true })!;
      return { dev, ino };
    };
    core.mkdirSync("/data/dir");
    core.writeFileSync("/data/dir/file", "a");
    core.writeFileSync("/data/other", "b");
    core.linkSync("/data/dir/file", "/data/hard");
    // Windows needs elevated rights to create symbolic links.
    const links = process.platform === "win32" ? [] : ["/data/soft", "/data/linked/file"];
    if (links.length) {
      core.symlinkSync("dir/file", "/data/soft");
      core.symlinkSync("dir", "/data/linked");
    }

    const file = id("/data/dir/file");
    expect(file.dev).not.toBe(0n);
    expect(file.ino).not.toBe(0n);
    expect(id("/data/other")).not.toEqual(file);
    for (const path of ["/data/hard", "/alias/dir/file", ...links]) {
      expect(id(path), path).toEqual(file);
    }
    if (links.length) {
      expect(core.lstatSync("/data/soft", { bigint: true })!.ino).not.toBe(file.ino);
    }
  });
});

test("ino follows a file through writes and renames", async () => {
  await withDirectory(async (root) => {
    const { core } = openData(root);
    const ino = (path: string) => core.statSync(path, { bigint: true })!.ino;
    core.writeFileSync("/data/log", "one");
    const original = ino("/data/log");
    const fd = core.openSync("/data/log", "r+");
    try {
      core.writeFileSync(fd, "changed");
      expect(ino("/data/log")).toBe(original);

      core.renameSync("/data/log", "/data/log.1");
      core.writeFileSync("/data/log", "two");
      expect(ino("/data/log.1")).toBe(original);
      expect(ino("/data/log")).not.toBe(original);
      expect(core.fstatSync(fd, { bigint: true })!.ino).toBe(original);
    } finally {
      core.closeSync(fd);
    }

    const directory = core.openSync("/data", "r");
    try {
      expect(core.fstatSync(directory, { bigint: true })!.ino).toBe(ino("/data"));
    } finally {
      core.closeSync(directory);
    }
  });
});

test("node:fs routes paths across preopens and shares descriptor state", async () => {
  await withDirectory(async (root) => {
    const nested = join(root, "second");
    await mkdir(nested);
    const filesystem = createFilesystem({ preopens: { "/tmp": root, "/tmp/nested": nested } });
    const preopens = {
      getDirectories: () =>
        filesystem.preopens.getDirectories() as unknown as [Descriptor, string][],
    };
    const fs = createFsCore(createWasiFsHost(preopens, () => "/tmp"));

    const first = fs.openSync("first", "w+");
    const second = fs.openSync(new URL("file:///tmp/nested/second%20file"), "w+");
    try {
      fs.writeFileSync(first, "one");
      fs.writeFileSync(second, "two");
      expect(fs.fstatSync(first)?.size).toBe(3);
      expect(await readFile(join(root, "first"), "utf8")).toBe("one");
      expect(await readFile(join(nested, "second file"), "utf8")).toBe("two");
    } finally {
      fs.closeSync(first);
      fs.closeSync(second);
    }
    expect(() => fs.readFileSync("/tmp-other/first")).toThrow(
      expect.objectContaining({ code: "EACCES" }),
    );
  });
});
