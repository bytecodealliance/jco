import * as native from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createFilesystem } from "@bytecodealliance/preview2-shim/filesystem";
import { createFsCore } from "../../../../../../src/wasi/0.2.x/node/24.x.x/fs/core.js";
import * as nodeHost from "../../../../../../src/wasi/0.2.x/node/24.x.x/fs-host-node.js";
import { createWasiFsHost } from "../../../../../../src/wasi/0.2.x/node/26.x.x/vfs/wasi-filesystem.js";
import type { Descriptor } from "../../../../../../src/wasi/0.2.x/node/26.x.x/vfs/wasi-types.js";
import { withDirectory } from "../helpers/vfs.js";

function wasiFs(root: string, enableMutateDirectory = false) {
  const filesystem = createFilesystem({ preopens: { "/data": root }, enableMutateDirectory });
  const preopens = {
    getDirectories: () => filesystem.preopens.getDirectories() as unknown as [Descriptor, string][],
  };
  return createFsCore(createWasiFsHost(preopens, () => "/data"));
}

describe.each(["Node", "WASI"])("%s filesystem provider", (backend) => {
  function withFs(run: (fs: ReturnType<typeof createFsCore>, root: string, dir: string) => void) {
    return withDirectory((root) => {
      run(
        backend === "Node" ? createFsCore(nodeHost) : wasiFs(root),
        root,
        backend === "Node" ? root : "/data",
      );
    });
  }

  test("cp copies directory trees, symlinks and timestamps and applies overwrite options", () =>
    withFs((fs, root, dir) => {
      const src = dir + "/source";
      const dest = dir + "/new/tree";
      fs.mkdirSync(src + "/sub", { recursive: true });
      const bytes = Buffer.alloc(150000, 0xab);
      fs.writeFileSync(src + "/sub/file", bytes);
      fs.utimesSync(src + "/sub/file", 1700000000, 1700000000);
      fs.symlinkSync("sub/file", src + "/link");
      expect(() => fs.cpSync(src, dest)).toThrow(
        expect.objectContaining({ code: "ERR_FS_EISDIR" }),
      );
      fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      expect(native.readFileSync(join(root, "new/tree/sub/file"))).toEqual(bytes);
      expect(native.statSync(join(root, "new/tree/sub/file")).mtimeMs).toBe(1700000000000);
      expect(fs.readlinkSync(dest + "/link")).toBe("sub/file");
      fs.cpSync(src + "/link", dest + "/followed", { dereference: true, recursive: true });
      expect(fs.lstatSync(dest + "/followed")?.isFile()).toBe(true);
      fs.writeFileSync(dest + "/sub/file", "keep");
      fs.cpSync(src + "/sub/file", dest + "/sub/file", { force: false });
      expect(fs.readFileSync(dest + "/sub/file", "utf8")).toBe("keep");
      expect(() =>
        fs.cpSync(src + "/sub/file", dest + "/sub/file", { force: false, errorOnExist: true }),
      ).toThrow(expect.objectContaining({ code: "ERR_FS_CP_EEXIST" }));
      fs.cpSync(src + "/sub/file", dest + "/sub/file");
      expect(native.readFileSync(join(root, "new/tree/sub/file"))).toEqual(bytes);
    }));

  test("cp rejects aliases of the source before changing either tree", () =>
    withFs((fs, root, dir) => {
      const src = dir + "/tree";
      fs.mkdirSync(src + "/sub", { recursive: true });
      fs.writeFileSync(src + "/file", "original");
      fs.linkSync(src + "/file", src + "/alias");
      expect(() => fs.cpSync(src + "/file", src + "/alias")).toThrow(
        expect.objectContaining({ code: "ERR_FS_CP_EINVAL" }),
      );
      expect(() => fs.cpSync(src, src + "/sub/copy", { recursive: true })).toThrow(
        expect.objectContaining({ code: "ERR_FS_CP_EINVAL" }),
      );
      expect(native.readdirSync(join(root, "tree/sub"))).toEqual([]);
      expect(fs.readFileSync(src + "/file", "utf8")).toBe("original");
    }));

  test("glob agrees with native Node for patterns, exclusions, directories and Dirents", () =>
    withFs((fs, root, dir) => {
      fs.mkdirSync(dir + "/src/nested", { recursive: true });
      for (const name of [
        "src/one.ts",
        "src/two.js",
        "src/nested/three.ts",
        "src/nested/ignored.md",
        "src/.dot.ts",
      ]) {
        fs.writeFileSync(dir + "/" + name, "");
      }
      for (const pattern of [
        ["src/**/*.{js,ts}", "src/one.ts"],
        ["**"],
        ["src/*/"],
        ["missing"],
        ["src/.dot.*"],
      ]) {
        for (const exclude of [[], ["src/nested/**"]]) {
          expect(fs.globSync(pattern, { cwd: dir, exclude }).sort()).toEqual(
            native.globSync(pattern, { cwd: root, exclude }).sort(),
          );
        }
      }
      const entries = fs.globSync("src/**/*.ts", { cwd: dir, withFileTypes: true }).map((e) => {
        if (typeof e === "string") {
          throw new Error("expected a Dirent");
        }
        return [e.name, e.parentPath.slice(dir.length), e.isFile()];
      });
      expect(entries.sort()).toEqual(
        native
          .globSync("src/**/*.ts", { cwd: root, withFileTypes: true })
          .map((e) => [e.name, e.parentPath.slice(root.length), e.isFile()])
          .sort(),
      );
      expect(fs.globSync(dir + "/src/one.*")).toEqual([dir + "/src/one.ts"]);
      expect(fs.globSync(dir + "/src/**/*.ts", { cwd: dir, exclude: ["src/nested/**"] })).toEqual([
        dir + "/src/one.ts",
      ]);
    }));

  test("mkdtemp creates distinct directories and rm removes a tree without following links", () =>
    withFs((fs, root, dir) => {
      const first = String(fs.mkdtempSync(dir + "/prefix-"));
      const second = String(fs.mkdtempSync(dir + "/prefix-"));
      expect(first.slice(dir.length)).toMatch(/^\/prefix-[a-zA-Z0-9]{6}$/);
      expect(first).not.toBe(second);
      expect(native.statSync(join(root, first.slice(dir.length))).isDirectory()).toBe(true);
      fs.writeFileSync(second + "/keep", "outside");
      fs.mkdirSync(first + "/sub");
      fs.writeFileSync(first + "/sub/file", "");
      fs.symlinkSync("../" + second.slice(dir.length + 1), first + "/link");
      expect(() => fs.rmSync(first)).toThrow(expect.objectContaining({ code: "ERR_FS_EISDIR" }));
      fs.rmSync(first, { recursive: true });
      expect(fs.existsSync(first)).toBe(false);
      expect(fs.readFileSync(second + "/keep", "utf8")).toBe("outside");
      expect(() => fs.rmSync(first)).toThrow(expect.objectContaining({ code: "ENOENT" }));
      fs.rmSync(first, { force: true });
      fs.rmSync(second + "/keep");
      expect(fs.existsSync(second + "/keep")).toBe(false);
    }));
});

test("mkdtemp retries a collision and rm retries a transient directory error", () =>
  withDirectory((root) => {
    const filesystem = createFilesystem({ preopens: { "/data": root } });
    const entries = filesystem.preopens.getDirectories() as unknown as [Descriptor, string][];
    const descriptor = entries[0][0];
    const fs = createFsCore(createWasiFsHost({ getDirectories: () => entries }, () => "/data"));
    const mkdir = vi.spyOn(descriptor, "createDirectoryAt").mockImplementationOnce((name) => {
      native.mkdirSync(join(root, name));
      throw "exist";
    });
    const name = String(fs.mkdtempSync("tmp-"));
    expect(mkdir).toHaveBeenCalledTimes(2);
    expect(name).not.toBe(mkdir.mock.calls[0][0]);
    const remove = vi.spyOn(descriptor, "removeDirectoryAt").mockImplementationOnce(() => {
      throw "busy";
    });
    fs.rmSync(name, { recursive: true, maxRetries: 1, retryDelay: 0 });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(native.readdirSync(root)).toEqual([mkdir.mock.calls[0][0]]);
  }));

test("tree operations respect nested mount points", () =>
  withDirectory((root) => {
    const parent = join(root, "parent");
    const mount = join(root, "mount");
    native.mkdirSync(join(parent, "tree/nested"), { recursive: true });
    native.mkdirSync(mount);
    native.writeFileSync(join(parent, "tree/nested/hidden"), "hidden");
    native.writeFileSync(join(mount, "mounted.txt"), "mounted");
    const filesystem = createFilesystem({
      preopens: { "/parent": parent, "/parent/tree/nested": mount },
    });
    const fs = createFsCore(
      createWasiFsHost(
        {
          getDirectories: () =>
            filesystem.preopens.getDirectories() as unknown as [Descriptor, string][],
        },
        () => "/parent",
      ),
    );
    expect(fs.globSync("tree/**/*.txt")).toEqual(["tree/nested/mounted.txt"]);
    fs.cpSync("tree", "copy", { recursive: true });
    expect(fs.readFileSync("copy/nested/mounted.txt", "utf8")).toBe("mounted");
    expect(fs.existsSync("copy/nested/hidden")).toBe(false);
    expect(() => fs.rmSync("tree", { recursive: true })).toThrow(
      expect.objectContaining({ code: "EBUSY" }),
    );
    expect(native.readFileSync(join(parent, "tree/nested/hidden"), "utf8")).toBe("hidden");
    expect(native.readFileSync(join(mount, "mounted.txt"), "utf8")).toBe("mounted");
  }));

test("recursive rm obtains mutation rights on each child directory", () =>
  withDirectory((root) => {
    const fs = wasiFs(root, true);
    fs.mkdirSync("tree/sub", { recursive: true });
    fs.writeFileSync("tree/sub/file", "contents");
    fs.rmSync("tree", { recursive: true });
    expect(native.readdirSync(root)).toEqual([]);
  }));
