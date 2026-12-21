import type { FsHost, FsPath } from "../../24.x.x/fs/types.js";
import type { HostImports } from "../../24.x.x/internal/wit-types.js";
import { createVfs } from "./core.js";
import type { VfsModule } from "./core.js";
import { path } from "./path.js";
import { createEACCES } from "./errors.js";
import {
  resolveStorageRoot,
  selectPreopen,
  validateStorageRoot,
  realpathWithin,
} from "./wasi-paths.js";
import { fileIdentity, wasiStats } from "./wasi-stats.js";
import { createWasiFiles } from "./wasi-files.js";
import { wasiCp } from "./wasi-copy.js";
import { wasiGlob } from "./wasi-glob.js";
import { wasiRm } from "./wasi-remove.js";
import { createWasiReaddir, makeDirectories } from "./wasi-directory.js";
import { unsupported, text, timestamp, wasiErrorCode, wrapWasiHost } from "./wasi-errors.js";
import type { Preopen, ResolvePath, WasiVfsOptions } from "./wasi-types.js";

export type { Descriptor, Preopen, StorageRoot, WasiVfsOptions } from "./wasi-types.js";
export { resolveStorageRoot } from "./wasi-paths.js";

/** Share one descriptor table across every path reachable from this filesystem. */
function createWasiHost(
  resolve: ResolvePath,
  initialCwd: () => string | undefined,
): HostImports<FsHost> {
  const { file, open, close, withFile, read, write, readFile, writeFile } =
    createWasiFiles(resolve);
  const readdir = createWasiReaddir(resolve);

  function statAt(value: FsPath, symlinkFollow: boolean) {
    const { descriptor, local } = resolve(value);
    return descriptor.statAt({ symlinkFollow }, local);
  }

  function statAtWithIdentity(value: FsPath, symlinkFollow: boolean) {
    const { descriptor, local, guestRoot } = resolve(value);
    return {
      stat: descriptor.statAt({ symlinkFollow }, local),
      identity: fileIdentity(guestRoot, local),
    };
  }

  const host: HostImports<FsHost> = {
    access(value, mode) {
      statAt(value, true);
      if (mode !== 0) {
        unsupported();
      }
    },
    appendFile: (value, data, opts) => writeFile(value, data, opts.flag ?? "a", opts.flush),
    writeFile: (value, data, opts) => writeFile(value, data, opts.flag ?? "w", opts.flush),
    readFile: (value, opts) => readFile(value, opts.flag),
    close,
    open: (value, flags) => open(value, flags),
    read,
    write,
    readdir: (value, opts) => readdir(value, opts.recursive, opts.withFileTypes),
    exists(value) {
      try {
        statAt(value, true);
        return true;
      } catch (error) {
        if (wasiErrorCode(error) === "no-entry" || wasiErrorCode(error) === "not-directory") {
          return false;
        }
        throw error;
      }
    },
    stat(value, opts) {
      try {
        const { stat, identity } = statAtWithIdentity(value, true);
        return wasiStats(stat, opts.bigint, identity);
      } catch (error) {
        if (wasiErrorCode(error) === "no-entry" && !opts.throwIfNoEntry) {
          return undefined;
        }
        throw error;
      }
    },
    lstat(value, opts) {
      try {
        const { stat, identity } = statAtWithIdentity(value, false);
        return wasiStats(stat, opts.bigint, identity);
      } catch (error) {
        if (wasiErrorCode(error) === "no-entry" && !opts.throwIfNoEntry) {
          return undefined;
        }
        throw error;
      }
    },
    fstat: (fd, opts) => wasiStats(file(fd).descriptor.stat(), opts.bigint, file(fd).identity),
    ftruncate: (fd, length) => file(fd).descriptor.setSize(BigInt(length)),
    truncate: (value, length) =>
      withFile({ tag: "path", val: value }, "r+", (fd) =>
        file(fd).descriptor.setSize(BigInt(length)),
      ),
    fsync: (fd) => file(fd).descriptor.sync(),
    fdatasync: (fd) => file(fd).descriptor.syncData(),
    futimes: (fd, atime, mtime) => file(fd).descriptor.setTimes(timestamp(atime), timestamp(mtime)),
    utimes(value, atime, mtime) {
      const { descriptor, local } = resolve(value);
      descriptor.setTimesAt({ symlinkFollow: true }, local, timestamp(atime), timestamp(mtime));
    },
    lutimes(value, atime, mtime) {
      const { descriptor, local } = resolve(value);
      descriptor.setTimesAt({}, local, timestamp(atime), timestamp(mtime));
    },
    readlink(value) {
      const { descriptor, local } = resolve(value);
      return descriptor.readlinkAt(local);
    },
    realpath(value) {
      const root = resolve(value);
      return path.join(
        root.guestRoot,
        realpathWithin(root, path.relative(root.directory, root.local)),
      );
    },
    unlink(value) {
      const { descriptor, local } = resolve(value);
      descriptor.unlinkFileAt(local);
    },
    rmdir(value) {
      const { descriptor, local } = resolve(value);
      descriptor.removeDirectoryAt(local);
    },
    rename(source, destination) {
      const from = resolve(source);
      const to = resolve(destination);
      from.descriptor.renameAt(from.local, to.descriptor, to.local);
    },
    link(source, destination) {
      const from = resolve(source);
      const to = resolve(destination);
      from.descriptor.linkAt({}, from.local, to.descriptor, to.local);
    },
    symlink(target, value) {
      const link = resolve(value);
      let stored = text(target);
      if (path.isAbsolute(stored)) {
        const to = resolve(target);
        if (to.descriptor !== link.descriptor) {
          throw createEACCES("symlink", stored);
        }
        stored = path.relative(path.dirname(link.local), to.local);
      }
      link.descriptor.symlinkAt(stored, link.local);
    },
    mkdir(value, opts) {
      const root = resolve(value);
      const target = root.local;
      if (!opts.recursive) {
        root.descriptor.createDirectoryAt(target);
        return undefined;
      }
      return makeDirectories(root, target);
    },
    copyFile(source, destination, mode) {
      if (mode & ~1) {
        unsupported();
      }
      writeFile(
        { tag: "path", val: destination },
        readFile({ tag: "path", val: source }),
        mode & 1 ? "wx" : "w",
        false,
      );
    },
    readv(fd, lengths, position) {
      const buffers: Uint8Array[] = [];

      let bytesRead = 0;
      for (const length of lengths) {
        const result = read(
          fd,
          length,
          position === undefined ? undefined : position + BigInt(bytesRead),
        );
        buffers.push(result.data);
        bytesRead += result.bytesRead;
        if (result.bytesRead < length) {
          break;
        }
      }
      return { bytesRead, buffers };
    },
    writev(fd, buffers, position) {
      let bytesWritten = 0;
      for (const buffer of buffers) {
        bytesWritten += write(
          fd,
          buffer,
          position === undefined ? undefined : position + BigInt(bytesWritten),
        );
      }
      return bytesWritten;
    },
    // `wasi:filesystem@0.2.12` has no permission bits. Only the lookup runs, so missing paths still fail.
    chmod(value, _mode) {
      statAt(value, true);
    },
    chown(value, _uid, _gid) {
      statAt(value, true);
    },
    fchmod(descriptor, _mode) {
      file(descriptor);
    },
    fchown(descriptor, _uid, _gid) {
      file(descriptor);
    },
    lchown(value, _uid, _gid) {
      statAt(value, false);
    },
    statfs: unsupported,
    cp: (source, destination, opts) => wasiCp(resolve, source, destination, opts),
    glob: (patterns, opts) => wasiGlob(resolve, patterns, opts, initialCwd() ?? "/"),
    mkdtemp(prefix) {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      for (let attempt = 0; attempt < 256; attempt++) {
        const random = new Uint8Array(6);
        if (globalThis.crypto?.getRandomValues) {
          globalThis.crypto.getRandomValues(random);
        } else {
          for (let i = 0; i < random.length; i++) {
            random[i] = Math.floor(Math.random() * 256);
          }
        }
        const name =
          prefix + Array.from(random, (byte) => alphabet[byte % alphabet.length]).join("");
        const { descriptor, local } = resolve({ tag: "text", val: name });
        try {
          descriptor.createDirectoryAt(local);
          return name;
        } catch (error) {
          if (wasiErrorCode(error) !== "exist") {
            throw error;
          }
        }
      }
      throw "exist";
    },
    rm: (value, opts) => wasiRm(resolve, value, opts),
  };

  return wrapWasiHost(host);
}

/** Resolve each node:fs path against the longest matching guest mount. */
export function createWasiFsHost(
  preopens: WasiVfsOptions["preopens"],
  initialCwd: () => string | undefined,
): HostImports<FsHost> {
  let directories: Preopen[] | undefined;
  return createWasiHost((value) => {
    const name = text(value);
    const absolute = path.isAbsolute(name)
      ? path.normalize(name)
      : path.resolve(initialCwd() ?? "/", name);
    directories ??= preopens.getDirectories();
    const [descriptor, mount] = selectPreopen(absolute, directories);
    const guestRoot = path.resolve("/", mount);
    return {
      descriptor,
      guestRoot,
      directory: ".",
      local: path.relative(guestRoot, absolute) || ".",
    };
  }, initialCwd);
}

export function createWasiVfs(options: WasiVfsOptions): VfsModule {
  return createVfs((guestRoot) => {
    const root = validateStorageRoot(
      (options.resolveRoot ?? resolveStorageRoot)(guestRoot, options.preopens.getDirectories()),
    );
    return createWasiHost(
      (value) => {
        const fullPath = path.normalize(text(value));
        const relative = path.relative(guestRoot, fullPath);
        if (relative === ".." || relative.startsWith("../")) {
          throw createEACCES("open", fullPath);
        }
        return { ...root, guestRoot, local: path.join(root.directory, relative) };
      },
      () => guestRoot,
    );
  });
}
