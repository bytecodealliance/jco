import { statSync } from "node:fs";
import fs from "node:fs/promises";
import nodePath from "node:path";
import process from "node:process";
import { Worker } from "node:worker_threads";

import { StreamReader, readableByteStreamFromReader } from "../stream.js";
import { FutureReader } from "../future.js";
import { ResourceWorker } from "../workers/resource-worker.js";
import { earlyDispose, registerDispose } from "../finalization.js";

import { FSError } from "./error.js";
import { wasiTypeFromDirent } from "./utils.js";

const symbolDispose = Symbol.dispose || Symbol.for("dispose");

/** Options of the Node.js filesystem, given where its preopens are created */
export interface NodeFilesystemOptions {
  /**
   * Enforce the `mutate-directory` descriptor flag
   *
   * When enabled, a directory opened without `mutate-directory` is read-only:
   * operations through it that create, rename, delete or modify filesystem
   * objects, or that open a handle which could, fail with `read-only`.
   *
   * Defaults to false for compatibility with guests that open a directory
   * without the flag and then modify its contents, as POSIX allows.
   */
  enableMutateDirectory?: boolean;
}

/**
 * Whether preopens created without `enableMutateDirectory` enforce
 * `mutate-directory`. Enforcing it by default breaks guests that omit the flag on
 * directories they modify, ex: those opening a directory with `O_RDONLY` before
 * calling `mkdirat` or `unlinkat` on it
 *
 * NOTE: this is a known gap. `wasi:filesystem` requires these operations to fail
 * with `read-only` on a directory opened without the flag, and by default they
 * succeed here. Enforcement is left opt-in for compatibility with such guests
 */
const DEFAULT_ENABLE_MUTATE_DIRECTORY = false;

let WORKER = null;
function worker() {
  return (WORKER ??= new ResourceWorker(
    () => new Worker(new URL("../workers/filesystem-worker.bundle.js", import.meta.url)),
  ));
}

/**
 * Write a byte stream to a file in the filesystem worker
 *
 * @param {import("node:fs/promises").FileHandle} handle The open file
 * @param {object} data A readable byte stream
 * @param {{ offset: bigint | number } | { append: true }} position Where to write, either
 *   at an offset within the file or at its end, wherever that is when each chunk is written
 * @returns {Promise<void>}
 * @throws {FSError} `payload.tag` contains mapped WASI error code
 */
async function writeFileViaStream(handle, data, position) {
  const stream = readableByteStreamFromReader(data, { name: "file write data" });

  try {
    await worker().run({ op: "write", fd: handle.fd, ...position, stream }, [stream]);
  } catch (err) {
    throw FSError.from(err);
  }
}

/**
 * Code of the error a worker operation fails with when the stream it was
 * producing could not take more output, see the filesystem worker
 */
const STREAM_CLOSED = "ERR_JCO_STREAM_CLOSED";

/**
 * Start a worker operation that produces a stream, ex: the contents of a file
 *
 * The operation ends when the consumer releases the stream before its end, ex:
 * when the guest drops it. As in Wasmtime, that is not an error. A stream that
 * is garbage collected without being released ends the operation the same
 * way, so that the worker does not wait on it forever.
 *
 * @param {(writable: WritableStream) => Promise<unknown>} start Starts the
 *   operation that writes to the transferable `writable`
 * @returns {[StreamReader, FutureReader]} The stream and the operation's result
 */
function streamFromWorker(start) {
  const transform = new TransformStream();
  const reader = transform.readable.getReader();

  // Shared with the finalizer, so it must not refer to `iterator`
  const state = { cancelled: false };
  const cancel = () => {
    state.cancelled = true;
    return reader.cancel().catch(() => {});
  };

  const iterator = {
    next() {
      return reader.read();
    },
    async return(value) {
      await cancel();
      return { done: true, value };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };

  // Generated bindings take the iterator out of the `StreamReader` and drop the
  // reader, so the iterator is the object whose collection means nothing can
  // read the stream anymore
  registerDispose(iterator, null, cancel, (cancelStream) => void cancelStream());

  const promise = start(transform.writable).catch((err) => {
    if (err?.code === STREAM_CLOSED) {
      if (state.cancelled) {
        return undefined;
      }
      // The stream failed although nothing here cancelled it, so the consumer
      // may have received only part of the output
      throw new FSError("io", "stream closed before all output was delivered", undefined, {
        cause: err,
      });
    }
    throw FSError.from(err);
  });

  return [new StreamReader(iterator), new FutureReader(promise)];
}

/**
 * Owns a Node.js `FileHandle` on behalf of a descriptor and the operations
 * started from it
 *
 * Stream operations run in the filesystem worker with the raw fd, and the
 * guest can drop the descriptor while one is still running, ex: by
 * dropping a `write-via-stream` result without awaiting it. Closing the handle
 * would fail the operation's remaining reads/writes or let them use
 * whichever file reuses the fd number. Closing therefore waits until the last
 * operation settles
 *
 * Every use of the handle goes through `use`, so that no operation can be
 * left holding a handle, or its fd, that has since been closed
 */
class SharedFileHandle {
  /** The Node.js file handle, or null once closed */
  #handle;
  /** Number of operations that are using the handle */
  #operations = 0;
  /** Whether the owning descriptor has been disposed */
  #closeRequested = false;

  /**
   * @param {import("node:fs/promises").FileHandle} handle The handle to own
   */
  constructor(handle) {
    this.#handle = handle;
  }

  /**
   * Run an operation, keeping the handle open until the operation settles
   *
   * @template T
   * @param {(handle: import("node:fs/promises").FileHandle) => Promise<T>} operation
   *   The operation to run with the open handle
   * @returns {Promise<T>} The operation's result
   */
  async use(operation) {
    this.#operations += 1;
    try {
      return await operation(this.#handle);
    } finally {
      this.#operations -= 1;
      this.#closeIfUnused();
    }
  }

  /** Close the handle now, or once the last operation using it settles */
  close() {
    this.#closeRequested = true;
    this.#closeIfUnused();
  }

  #closeIfUnused() {
    if (this.#closeRequested && this.#operations === 0 && this.#handle) {
      const handle = this.#handle;
      this.#handle = null;
      // This runs once the descriptor is gone and the last operation has
      // settled, so no caller is left that a failure to close could be reported to
      handle.close().catch(() => {});
    }
  }
}

class Descriptor {
  #preopens = preopenEntries;
  /**
   * Owner of the Node.js file handle for file operations (FileHandle from
   * fs.promises.open), which keeps it open for in-flight operations. Null
   * for preopens and once the descriptor is disposed
   */
  #sharedHandle;
  /** Descriptor flags */
  #mode;
  /** Absolute filesystem path to the file or directory */
  #fullPath;
  /** Cleanup finalizer */
  #finalizer;
  /** Host filesystem path for preopened directories */
  #hostPreopen;
  /** Whether this descriptor refers to a directory. */
  #isDirectory = false;
  /**
   * Whether `mutate-directory` is enforced, as chosen for the preopen this
   * descriptor descends from
   */
  #enableMutateDirectory = DEFAULT_ENABLE_MUTATE_DIRECTORY;
  /**
   * Device and inode of the object this descriptor was opened on, or null when
   * not known. Node has no `openat()`, so path operations go through the
   * remembered path, and this tells whether that path still leads to the
   * same directory
   */
  #identity = null;

  static _create(handle, mode, fullPath, isDirectory = false, identity = null) {
    const {
      read = false,
      write = false,
      fileIntegritySync = false,
      dataIntegritySync = false,
      requestedWriteSync = false,
      mutateDirectory = false,
    } = mode;

    const merged = {
      read,
      write,
      fileIntegritySync,
      dataIntegritySync,
      requestedWriteSync,
      mutateDirectory,
    };

    const desc = new Descriptor();
    desc.#sharedHandle = new SharedFileHandle(handle);
    desc.#fullPath = fullPath;
    desc.#isDirectory = isDirectory;
    desc.#identity = identity;
    desc.#mode = merged;
    desc.#finalizer = registerDispose(desc, null, desc.#sharedHandle, (sharedHandle) =>
      sharedHandle.close(),
    );

    return desc;
  }

  static _createPreopen(
    hostPreopen,
    registry = preopenEntries,
    { enableMutateDirectory = DEFAULT_ENABLE_MUTATE_DIRECTORY }: NodeFilesystemOptions = {},
  ) {
    const desc = new Descriptor();
    desc.#preopens = registry;
    desc.#enableMutateDirectory = enableMutateDirectory;
    desc.#isDirectory = true;
    desc.#mode = {
      read: true,
      write: false,
      fileIntegritySync: false,
      dataIntegritySync: false,
      requestedWriteSync: false,
      mutateDirectory: true,
    };

    if (hostPreopen.endsWith("/")) {
      desc.#hostPreopen = hostPreopen.slice(0, -1) || "/";
    } else {
      desc.#hostPreopen = hostPreopen;
    }

    // Windows requires UNC paths at minimum
    if (process.platform === "win32") {
      desc.#hostPreopen = desc.#hostPreopen.replace(/\\/g, "/");
      if (desc.#hostPreopen === "/") {
        desc.#hostPreopen = "//";
      }
    }

    // A preopen that does not exist yet is identified when it is first used
    if (desc.#hostPreopen !== UNBOUNDED_PREOPEN) {
      try {
        desc.#identity = fileIdentity(statSync(desc.#hostPreopen, { bigint: true }));
      } catch {
        desc.#identity = null;
      }
    }
    return desc;
  }

  [symbolDispose]() {
    if (this.#finalizer) {
      earlyDispose(this.#finalizer);
      this.#finalizer = null;
    }
    this.#sharedHandle = null;
  }

  /**
   * Return a stream for reading from a file.
   * WIT:
   * ```
   * read-via-stream: func(offset: filesize) -> tuple<stream<u8>, future<result<_, error-code>>>
   * ```
   *
   * @param {bigint} offset The offset within the file.
   * @returns {{stream: StreamReader, future: FutureReader}}
   *   A tuple: a readable byte stream and a future that resolves to an error code.
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  readViaStream(offset) {
    this.#ensureHandle();
    const sharedHandle = this.#sharedHandle;
    return streamFromWorker((stream) =>
      sharedHandle.use((handle) =>
        worker().run({ op: "read", fd: handle.fd, offset, stream }, [stream]),
      ),
    );
  }

  /**
   * Write to a file via a byte stream.
   * WIT:
   * ```
   * write-via-stream: async func(data: stream<u8>, offset: filesize) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {object} data A readable byte stream.
   * @param {bigint} offset The offset within the file.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async writeViaStream(data, offset) {
    this.#ensureWritable(data);
    return this.#sharedHandle.use((handle) => writeFileViaStream(handle, data, { offset }));
  }

  /**
   * Append to a file via a byte stream.
   * WIT:
   * ```
   * append-via-stream: async func(data: stream<u8>) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {object} data A readable byte stream.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async appendViaStream(data) {
    this.#ensureWritable(data);
    // The worker looks up the end of the file for each chunk as it writes it
    return this.#sharedHandle.use((handle) => writeFileViaStream(handle, data, { append: true }));
  }

  /**
   * Advisory on file access patterns.
   * WIT:
   * ```
   * advise: async func(offset: filesize, length: filesize, advice: advice) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {bigint} offset Start of the region.
   * @param {bigint} length Length of the region.
   * @param {string} advice One of the Wasi `advice` values.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async advise(offset, length, advice) {
    this.#ensureHandle();
    try {
      // The fd is only read once the module has loaded, so the handle is held until then
      await this.#sharedHandle.use(async (handle) => {
        const { fadvise } = await import("@bytecodealliance/jco-node-fs");
        fadvise(handle.fd, offset, length, advice);
      });
    } catch (error) {
      throw FSError.from(error);
    }
  }

  /**
   * Synchronize file data to disk.
   * WIT:
   * ```
   * sync-data: async func() -> result<_, error-code>
   * ```
   *
   * @async
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async syncData() {
    this.#ensureHandle();
    try {
      await this.#sharedHandle.use((handle) => handle.datasync());
    } catch (e) {
      // On windows, `sync_data` uses `FileFlushBuffers` which fails with `EPERM` if
      // the file is not upen for writing. Ignore this error, for POSIX compatibility.
      if (process.platform === "win32" && e.code === "EPERM") {
        return;
      }
      throw FSError.from(e);
    }
  }

  /**
   * Get flags associated with a descriptor.
   * WIT:
   * ```
   * get-flags: async func() -> result<descriptor-flags, error-code>
   * ```
   *
   * @async
   * @returns {Promise<object>} The descriptor flags object.
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async getFlags() {
    // A copy, so that changing the result cannot change what the descriptor permits
    const flags = { ...this.#mode };

    // Without enforcement every directory can be mutated, whichever flags it
    // was opened with, and the flag has no meaning for a file
    if (!this.#enableMutateDirectory) {
      flags.mutateDirectory = this.#isDirectory;
    }

    return flags;
  }

  /**
   * Get the dynamic type of a descriptor.
   * WIT:
   * ```
   * get-type: async func() -> result<descriptor-type, error-code>
   * ```
   *
   * @async
   * @returns {Promise<string>} The descriptor type.
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async getType() {
    if (this.#hostPreopen) {
      return { tag: "directory" };
    }
    try {
      this.#ensureHandle();
      const stats = await this.#sharedHandle.use((handle) => handle.stat());
      return wasiTypeFromDirent(stats);
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Adjust the size of an open file.
   * WIT:
   * ```
   * set-size: async func(size: filesize) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {bigint} size The new size.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async setSize(size) {
    this.#ensureHandle();

    if (size > Number.MAX_SAFE_INTEGER) {
      throw new FSError("invalid");
    }

    try {
      await this.#sharedHandle.use((handle) => handle.truncate(Number(size)));
    } catch (e) {
      if (process.platform === "win32" && e.code === "EPERM") {
        throw new FSError("access");
      }
      throw FSError.from(e);
    }
  }

  /**
   * Adjust the timestamps of an open file or directory.
   * WIT:
   * ```
   * set-times: async func(data-access-timestamp: new-timestamp, data-modification-timestamp: new-timestamp) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {object} atimeDesc new-timestamp descriptor
   * @param {object} mtimeDesc new-timestamp descriptor
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async setTimes(atimeDesc, mtimeDesc) {
    this.#ensureHandle();
    const sharedHandle = this.#sharedHandle;

    // Timestamps are metadata, which a read-only descriptor must not modify
    if (this.#enableMutateDirectory) {
      if (this.#isDirectory) {
        this.#assertCanMutateDirectory();
      } else if (!this.#mode.write) {
        throw new FSError("read-only");
      }
    }

    const { atime, mtime } = await this.#computeTimestamps(atimeDesc, mtimeDesc, () => this.stat());

    try {
      await sharedHandle.use((handle) => handle.utimes(atime, mtime));
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Read directory entries via a stream.
   * WIT:
   * ```
   * read-directory: async func() -> tuple<stream<directory-entry>, future<result<_, error-code>>>
   * ```
   *
   * @async
   * @returns {{stream: StreamReader, future: FutureReader}}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  readDirectory() {
    const fullPath = this.#fullPath ?? this.#hostPreopen;
    if (!fullPath) {
      throw new FSError("invalid");
    }

    // The worker checks the identity right before it opens the directory
    const identity = this.#identity;

    return streamFromWorker((stream) =>
      worker().run({ op: "readDir", fullPath, stream, identity }, [stream]),
    );
  }

  /**
   * Synchronize data & metadata to disk.
   * WIT:
   * ```
   * sync: async func() -> result<_, error-code>
   * ```
   *
   * @async
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async sync() {
    return this.#hostPreopen ? this.#syncDir() : this.#syncFile();
  }

  /**
   * Create a directory.
   * WIT:
   * ```
   * create-directory-at: async func(path: string) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {string} path Relative path.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async createDirectoryAt(path) {
    const full = await this.#resolveSandboxedPath(path, false, "exist");
    this.#assertCanMutateDirectory();
    try {
      await fs.mkdir(full);
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Return attributes of an open file or directory.
   * WIT:
   * ```
   * stat: async func() -> result<descriptor-stat, error-code>
   * ```
   *
   * @async
   * @returns {Promise<object>} File statistics.
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async stat() {
    try {
      let s;
      if (this.#hostPreopen) {
        s = await fs.stat(await this.#resolveBase(), { bigint: true });
      } else {
        this.#ensureHandle();
        s = await this.#sharedHandle.use((handle) => handle.stat({ bigint: true }));
      }

      return descriptorStat(s);
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Adjust timestamps on a file or symlink.
   * WIT:
   * ```
   * set-times-at: async func(
   *   path-flags: path-flags,
   *   path: string,
   *   data-access-timestamp: new-timestamp,
   *   data-modification-timestamp: new-timestamp
   * ) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {object} flags Path flags.
   * @param {string} path Relative path.
   * @param {object} atimeDesc New access timestamp.
   * @param {object} mtimeDesc New modification timestamp.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async statAt(flags, path) {
    const full = await this.#resolveSandboxedPath(path, Boolean(flags.symlinkFollow));
    return this.#statPath(full, Boolean(flags.symlinkFollow));
  }

  /**
   * Adjust timestamps on a file or symlink.
   * WIT:
   * ```
   * set-times-at: async func(
   *   path-flags: path-flags,
   *   path: string,
   *   data-access-timestamp: new-timestamp,
   *   data-modification-timestamp: new-timestamp
   * ) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {object} flags Path flags.
   * @param {string} path Relative path.
   * @param {object} atimeDesc New access timestamp.
   * @param {object} mtimeDesc New modification timestamp.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async setTimesAt(flags, path, atimeDesc, mtimeDesc) {
    const full = await this.#resolveSandboxedPath(path, Boolean(flags.symlinkFollow));
    this.#assertCanMutateDirectory();

    // The path was checked above, so it is not checked again for the lookup of
    // the current timestamps. Without symlink-follow, an unchanged timestamp
    // is the symlink's own
    const { atime, mtime } = await this.#computeTimestamps(atimeDesc, mtimeDesc, () =>
      this.#statPath(full, Boolean(flags.symlinkFollow)),
    );

    if (!flags.symlinkFollow && !fs.lutimes) {
      throw new FSError("unsupported");
    }

    try {
      const utimesFn = flags.symlinkFollow ? fs.utimes : fs.lutimes;
      await utimesFn(full, atime, mtime);
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Create a hard link.
   * WIT:
   * ```
   * link-at: async func(
   *   old-path-flags: path-flags,
   *   old-path: string,
   *   new-descriptor: borrow<descriptor>,
   *   new-path: string
   * ) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {object} oldFlags Old path flags.
   * @param {string} oldPath Source path.
   * @param {Descriptor} newDesc Target descriptor.
   * @param {string} newPath Destination path.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async linkAt(oldFlags, oldPath, newDesc, newPath) {
    // `fs.link` follows a symlink in `oldPath` on some platforms, such as
    // macOS, regardless of `oldFlags`, so that symlink's target is checked.
    // Linux links the symlink itself unless asked to follow it
    const followsOldPath = Boolean(oldFlags.symlinkFollow) || process.platform !== "linux";
    const src = await this.#resolveSandboxedPath(oldPath, followsOldPath);
    const dst = await newDesc.#resolveSandboxedPath(newPath, false, "exist");

    // A link adds an entry to the new directory and changes the link count of
    // an object in the old one
    this.#assertCanMutateDirectory();
    newDesc.#assertCanMutateDirectory();

    // On Windows, a trailing '/' means the path is treated as a
    // directory and hard links to directory are not supported
    if (process.platform === "win32" && dst.endsWith("/")) {
      throw new FSError("no-entry");
    }

    try {
      await fs.link(src, dst);
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Open a file or directory.
   * WIT:
   * ```
   * open-at: async func(
   *   path-flags: path-flags,
   *   path: string,
   *   open-flags: open-flags,
   *   %flags: descriptor-flags
   * ) -> result<descriptor, error-code>
   * ```
   *
   * @async
   * @param {object} pf - path flags
   * @param {string} path - relative path
   * @param {object} of - open flags
   * @param {object} df - descriptor flags
   * @returns {Promise<Descriptor>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async openAt(pf, path, of, df) {
    if (!this.#preopens.length) {
      throw new FSError("access");
    }

    // Windows has no `O_NOFOLLOW`, so opening can follow a symlink in the final
    // component even without `symlinkFollow`, and that symlink's target is checked.
    // Elsewhere `O_NOFOLLOW` makes the open itself fail on a final symlink
    const followsFinal = Boolean(pf.symlinkFollow) || process.platform === "win32";
    const fullPath = await this.#resolveSandboxedPath(path, followsFinal);
    const target = stripTrailingSlash(fullPath);

    // Checked against the request as given, before any flag is implied below.
    // A request for `mutate-directory` through a directory that lacks it fails
    // even when it turns out to open a file, so no handle gains the flag
    if (df.write || df.mutateDirectory || of.create || of.truncate) {
      this.#assertCanMutateDirectory();
    }

    const mode = {
      ...df,
      read: df.read || !df.write,
      write: df.write || of.create || of.truncate,
    };

    const makeFsFlags = () => {
      let fsFlags = 0;
      if (of.create) {
        fsFlags |= fs.constants.O_CREAT;
      }
      if (of.directory) {
        fsFlags |= fs.constants.O_DIRECTORY;
      }
      if (of.exclusive) {
        fsFlags |= fs.constants.O_EXCL;
      }
      if (of.truncate) {
        fsFlags |= fs.constants.O_TRUNC;
      }
      if (mode.read && mode.write) {
        fsFlags |= fs.constants.O_RDWR;
      } else if (mode.write) {
        fsFlags |= fs.constants.O_WRONLY;
      } else if (mode.read) {
        fsFlags |= fs.constants.O_RDONLY;
      }
      if (df.fileIntegritySync) {
        fsFlags |= fs.constants.O_SYNC;
      }
      if (df.requestedWriteSync) {
        fsFlags |= fs.constants.O_SYNC;
      }
      if (df.dataIntegritySync) {
        fsFlags |= fs.constants.O_DSYNC;
      }
      if (!pf.symlinkFollow) {
        fsFlags |= fs.constants.O_NOFOLLOW;
      }
      return fsFlags;
    };

    const fsFlags = makeFsFlags();

    if (process.platform === "win32") {
      if (!pf.symlinkFollow && !of.create) {
        const isSymlink = await fs
          .lstat(fullPath)
          .then((p) => p.isSymbolicLink())
          .catch(() => false);

        if (isSymlink) {
          const tag = of.directory ? "not-directory" : "loop";
          throw new FSError(tag);
        }
      }

      if (pf.symlinkFollow && of.directory) {
        const isFile = await fs
          .stat(fullPath)
          .then((p) => !p.isDirectory())
          .catch(() => false);

        if (isFile) {
          throw new FSError("not-directory");
        }
      }
    }

    try {
      const handle = await fs.open(target, fsFlags);
      const stats = await handle.stat({ bigint: true });
      const isDir = stats.isDirectory();
      // Some toolchains request `mutate-directory` along with `write` on any
      // open, including that of a file. With enforcement the flag is kept on
      // directories only, so a file never carries it. The request has passed
      // this directory's check above, and writing the file still takes `write`
      const childMode = this.#enableMutateDirectory
        ? { ...mode, mutateDirectory: isDir && Boolean(df.mutateDirectory) }
        : mode;
      const desc = descriptorCreate(handle, childMode, fullPath, isDir, fileIdentity(stats));
      desc.#preopens = this.#preopens;
      desc.#enableMutateDirectory = this.#enableMutateDirectory;

      if (fullPath.endsWith("/") && !isDir) {
        desc[symbolDispose]();
        throw new FSError("not-directory");
      }
      return desc;
    } catch (err) {
      if (err.code === "ERR_INVALID_ARG_VALUE") {
        throw new FSError(process.platform === "win32" ? "no-entry" : "invalid");
      }
      throw FSError.from(err);
    }
  }

  /**
   * Read the contents of a symbolic link.
   * WIT:
   * ```
   * readlink-at: async func(path: string) -> result<string, error-code>
   * ```
   *
   * @async
   * @param {string} path Relative path.
   * @returns {Promise<string>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async readlinkAt(path) {
    const full = await this.#resolveSandboxedPath(path, false);
    let target;
    try {
      target = await fs.readlink(full);
    } catch (e) {
      throw FSError.from(e);
    }
    // A relative target is returned even if it leads outside this directory,
    // but an absolute target is a host path, which is not exposed
    if (nodePath.isAbsolute(target)) {
      throw new FSError("not-permitted");
    }
    return target;
  }

  /**
   * Remove a directory.
   * WIT:
   * ```
   * remove-directory-at: async func(path: string) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {string} path Relative path.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async removeDirectoryAt(path) {
    const full = await this.#resolveSandboxedPath(path, false, "invalid");
    this.#assertCanMutateDirectory();
    try {
      await fs.rmdir(full);
    } catch (e) {
      if (process.platform === "win32" && e.code === "ENOENT") {
        throw new FSError("not-directory");
      }
      throw FSError.from(e);
    }
  }

  /**
   * Rename a filesystem object.
   * WIT:
   * ```
   * rename-at: async func(old-path: string, new-descriptor: borrow<descriptor>, new-path: string) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {string} oldPath Source path.
   * @param {Descriptor} newDesc Target descriptor.
   * @param {string} newPath Destination path.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async renameAt(oldPath, newDesc, newPath) {
    const src = await this.#resolveSandboxedPath(oldPath, false, "invalid");
    const dst = await newDesc.#resolveSandboxedPath(newPath, false, "invalid");

    // A rename removes an entry from the old directory and adds one to the new
    this.#assertCanMutateDirectory();
    newDesc.#assertCanMutateDirectory();

    try {
      await fs.rename(src, dst);
    } catch (e) {
      if (process.platform === "win32" && e.code === "EPERM") {
        throw new FSError("access");
      }
      throw FSError.from(e);
    }
  }

  /**
   * Create a symbolic link.
   * WIT:
   * ```
   * symlink-at: async func(old-path: string, new-path: string) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {string} target Link target.
   * @param {string} path Destination path.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async symlinkAt(target, path) {
    if (target.startsWith("/")) {
      throw new FSError("not-permitted");
    }
    const full = await this.#resolveSandboxedPath(path, false, "exist");
    this.#assertCanMutateDirectory();

    try {
      await fs.symlink(target, full);
    } catch (e) {
      if (full.endsWith("/") && e.code === "EEXIST") {
        const isDir = (await fs.stat(full)).isDirectory();
        const isWin = process.platform === "win32";
        if (!isDir) {
          const tag = isWin ? "no-entry" : "not-directory";
          throw new FSError(tag);
        }
      }

      if (process.platform === "win32" && ["EPERM", "EEXIST"].includes(e.code)) {
        throw new FSError("no-entry");
      }

      throw FSError.from(e);
    }
  }

  /**
   * Unlink a filesystem object that is not a directory.
   * WIT:
   * ```
   * unlink-file-at: async func(path: string) -> result<_, error-code>
   * ```
   *
   * @async
   * @param {string} path Relative path.
   * @returns {Promise<void>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async unlinkFileAt(path) {
    const full = await this.#resolveSandboxedPath(path, false, UNLINK_DIRECTORY_ERROR);
    this.#assertCanMutateDirectory();

    if (full.endsWith("/")) {
      const isDir = (await fs.stat(full)).isDirectory();
      if (isDir) {
        throw new FSError(UNLINK_DIRECTORY_ERROR);
      }
    }

    try {
      await fs.unlink(full);
    } catch (err) {
      if (process.platform === "win32" && err.code === "EPERM") {
        throw new FSError("access");
      } else {
        throw FSError.from(err);
      }
    }
  }

  /**
   * Test whether two descriptors refer to the same object.
   * WIT:
   * ```
   * is-same-object: async func(other: borrow<descriptor>) -> bool
   * ```
   *
   * @async
   * @param {Descriptor} other Another descriptor.
   * @returns {Promise<boolean>}
   */
  async isSameObject(other) {
    const [left, right] = await Promise.all([this.#statForIdentity(), other.#statForIdentity()]);
    return left.dev === right.dev && left.ino === right.ino;
  }

  /**
   * Return a hash of the metadata associated with this descriptor.
   * WIT:
   * ```
   * metadata-hash: async func() -> result<metadata-hash-value, error-code>
   * ```
   *
   * @async
   * @returns {Promise<{upper: bigint, lower: bigint}>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async metadataHash() {
    try {
      const s = await this.#statForIdentity();
      return { upper: s.mtimeNs, lower: s.ino };
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Return a hash of the metadata via path.
   * WIT:
   * ```
   * metadata-hash-at: async func(path-flags: path-flags, path: string) -> result<metadata-hash-value, error-code>
   * ```
   *
   * @async
   * @param {object} flags Path flags.
   * @param {string} path Relative path.
   * @returns {Promise<{upper: bigint, lower: bigint}>}
   * @throws {FSError} `payload.tag` contains mapped WASI error code.
   */
  async metadataHashAt(flags, path) {
    const full = await this.#resolveSandboxedPath(path, Boolean(flags.symlinkFollow));
    try {
      const statFn = flags.symlinkFollow ? fs.stat : fs.lstat;
      const s = await statFn(full, { bigint: true });
      return { upper: s.mtimeNs, lower: s.ino };
    } catch (e) {
      throw FSError.from(e);
    }
  }

  async #syncDir() {
    try {
      const handle = await fs.open(await this.#resolveBase(), fs.constants.O_RDONLY);
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (e) {
      throw FSError.from(e);
    }
  }

  async #syncFile() {
    this.#ensureHandle();
    try {
      await this.#sharedHandle.use((handle) => handle.sync());
    } catch (e) {
      // On windows, `sync_data` uses `FileFlushBuffers` which fails with `EPERM` if
      // the file is not upen for writing. Ignore this error, for POSIX compatibility.
      if (process.platform === "win32" && e.code === "EPERM") {
        return;
      }
      throw FSError.from(e);
    }
  }

  #getNewTimestamp(newTimestamp, oldTimestamp) {
    switch (newTimestamp.tag) {
      case "now":
        return Math.floor(Date.now() / 1e3);
      case "no-change":
        return timestampToSec(oldTimestamp);
      case "timestamp":
        return timestampToSec(newTimestamp.val);
      default:
        throw new FSError("invalid", `Unknown new-timestamp tag: ${newTimestamp.tag}`);
    }
  }

  /**
   * Resolve a pair of `new-timestamp` values to the times to set
   *
   * @param {object} atimeDesc New access timestamp
   * @param {object} mtimeDesc New modification timestamp
   * @param {() => Promise<object>} currentStat Looks up the `descriptor-stat` of the
   *   object whose times are set, called only if a timestamp is `no-change`
   * @returns {Promise<{ atime: number, mtime: number }>} The times in seconds
   * @throws {FSError} `payload.tag` contains mapped WASI error code
   */
  async #computeTimestamps(atimeDesc, mtimeDesc, currentStat) {
    let stats;
    if (atimeDesc.tag === "no-change" || mtimeDesc.tag === "no-change") {
      stats = await currentStat();
    }

    const atime = this.#getNewTimestamp(atimeDesc, stats?.dataAccessTimestamp);
    const mtime = this.#getNewTimestamp(mtimeDesc, stats?.dataModificationTimestamp);
    return { atime, mtime };
  }

  /**
   * Return attributes of the object at a path that has passed the sandbox check
   *
   * @param {string} full Absolute host path
   * @param {boolean} followSymlinks Whether to stat a final symlink's target or the symlink
   * @returns {Promise<object>} The `descriptor-stat`
   * @throws {FSError} `payload.tag` contains mapped WASI error code
   */
  async #statPath(full, followSymlinks) {
    try {
      const statFn = followSymlinks ? fs.stat : fs.lstat;
      return descriptorStat(await statFn(full, { bigint: true }));
    } catch (e) {
      throw FSError.from(e);
    }
  }

  /**
   * Resolve the directory this descriptor was opened on to a host path
   *
   * The remembered path is resolved again on every use. It is only accepted
   * while it leads to the directory that was opened: if that directory, or one
   * of its parents, has since been replaced, ex: by a symlink, the path may
   * lead anywhere, including outside the preopen.
   *
   * @returns {Promise<string>} The directory's host path, containing no symlinks
   * @throws {FSError} `not-permitted` if the path no longer leads to the directory,
   *   otherwise `payload.tag` contains mapped WASI error code
   */
  async #resolveBase() {
    const base = this.#hostPreopen ?? this.#fullPath;

    // The unbounded Windows preopen is not a directory, there is nothing to resolve
    if (base === UNBOUNDED_PREOPEN) {
      return base;
    }

    let resolved;
    let stats;
    try {
      resolved = await fs.realpath(base);
      stats = await fs.stat(resolved, { bigint: true });
    } catch (err) {
      throw FSError.from(err);
    }

    const identity = fileIdentity(stats);
    if (this.#hostPreopen) {
      this.#identity ??= identity;
    }
    if (identity.dev !== this.#identity?.dev || identity.ino !== this.#identity?.ino) {
      throw new FSError("not-permitted");
    }

    return process.platform === "win32" ? resolved.replaceAll("\\", "/") : resolved;
  }

  #normalizeSubpath(subpath) {
    subpath = subpath.replaceAll("\\", "/").replace(/\/\/+/g, "/");

    if (subpath === "") {
      throw new FSError("no-entry");
    }

    if (subpath.startsWith("/")) {
      throw new FSError("not-permitted");
    }

    const segments = [];
    for (const seg of subpath.split("/")) {
      if (seg === "" || seg === ".") {
        continue;
      }
      if (seg === "..") {
        if (segments.length === 0) {
          throw new FSError("not-permitted");
        }
        segments.pop();
      } else {
        segments.push(seg);
      }
    }

    return segments;
  }

  async #statForIdentity() {
    if (this.#hostPreopen) {
      return fs.stat(await this.#resolveBase(), { bigint: true });
    }
    this.#ensureHandle();
    return this.#sharedHandle.use((handle) => handle.stat({ bigint: true }));
  }

  // WASI paths are always relative to a directory descriptor. During path
  // resolution, both `..` and symlinks must not escape that descriptor's base.
  //
  // `followFinal` says whether the operation follows a symlink in the final
  // path component. An operation that does not, such as `lstat` or `unlink`,
  // acts on the symlink itself, so the symlink's target is not checked
  //
  // Returns the host path for the filesystem operation: the normalized subpath
  // below this descriptor's directory, see `#resolveBase`
  //
  // An operation that removes, moves or creates the entry it names passes
  // `ownDirectoryError`, the WASI error code to fail with if the path names
  // the directory of this descriptor itself, ex: `./.` or `a/..`. A preopen
  // that is removed or moved away would leave its host path free for something
  // else to take its place
  async #resolveSandboxedPath(
    subpath,
    followFinal: boolean,
    ownDirectoryError?: "exist" | "invalid" | typeof UNLINK_DIRECTORY_ERROR,
  ): Promise<string> {
    if (!this.#isDirectory) {
      throw new FSError("not-directory");
    }

    // Validate the same normalized path that the filesystem operation will use.
    // Otherwise an ENOENT segment followed by `..` can stop validation before a
    // surviving symlink that the returned path later exposes.
    const segments = this.#normalizeSubpath(subpath);
    if (ownDirectoryError && segments.length === 0) {
      throw new FSError(ownDirectoryError);
    }
    const checkedSegments = followFinal ? segments : segments.slice(0, -1);

    const base = await this.#resolveBase();
    const baseResolved = nodePath.resolve(base);
    const fullPath =
      segments.length === 0 ? base : `${stripTrailingSlash(base)}/${segments.join("/")}`;

    // Walk the path one component at a time, as the kernel does. `current` is
    // always a path below the base that contains no symlinks. A symlink is not
    // stepped into, its target's components are queued and walked in turn, so
    // a symlink that points at another symlink is checked at every level.
    let current = baseResolved;
    const pending = [...checkedSegments];
    let symlinksFollowed = 0;

    while (pending.length > 0) {
      const seg = pending.shift();
      if (seg === "" || seg === ".") {
        continue;
      }

      // Only a symlink's target can contribute `..`, since the subpath is normalized
      if (seg === "..") {
        current = nodePath.dirname(current);
        if (!isWithinPath(baseResolved, current)) {
          throw new FSError("not-permitted");
        }
        continue;
      }

      const next = nodePath.join(current, seg);
      let stat;
      try {
        stat = await fs.lstat(next);
      } catch (err) {
        if (err.code === "ENOENT") {
          return fullPath;
        }
        throw FSError.from(err);
      }

      if (!stat.isSymbolicLink()) {
        current = next;
        continue;
      }

      symlinksFollowed += 1;
      if (symlinksFollowed > MAX_SYMLINKS_FOLLOWED) {
        throw new FSError("loop");
      }

      let target;
      try {
        target = await fs.readlink(next);
      } catch (err) {
        throw FSError.from(err);
      }

      // A relative target continues from the symlink's directory. An absolute
      // target is only allowed below the base, and is walked again from there
      if (nodePath.isAbsolute(target)) {
        const targetResolved = nodePath.resolve(target);
        if (!isWithinPath(baseResolved, targetResolved)) {
          throw new FSError("not-permitted");
        }
        current = baseResolved;
        target = nodePath.relative(baseResolved, targetResolved);
      }
      pending.unshift(...target.split(PATH_SEPARATORS));
    }

    return fullPath;
  }

  /**
   * Check that this descriptor may be used to change the contents of its directory
   *
   * Does nothing unless the preopen this descriptor descends from was created
   * with `enableMutateDirectory`, see `DEFAULT_ENABLE_MUTATE_DIRECTORY`
   *
   * @throws {FSError} `not-directory` if this is not a directory, `read-only` if it
   *   was opened without `mutate-directory`
   */
  #assertCanMutateDirectory() {
    if (!this.#enableMutateDirectory) {
      return;
    }

    if (!this.#isDirectory) {
      throw new FSError("not-directory");
    }

    if (!this.#mode.mutateDirectory) {
      throw new FSError("read-only");
    }
  }

  #ensureHandle() {
    if (!this.#sharedHandle) {
      throw new FSError("bad-descriptor");
    }
  }

  #ensureWritable(data) {
    this.#ensureHandle();
    if (!this.#mode.write) {
      data?.[symbolDispose]?.();
      data?.close?.();
      throw new FSError("bad-descriptor");
    }
  }
}

const descriptorCreatePreopen = Descriptor._createPreopen;
delete Descriptor._createPreopen;

const descriptorCreate = Descriptor._create;
delete Descriptor._create;

/**
 * Build a WASI `descriptor-stat` from Node.js file attributes
 *
 * @param {import("node:fs").BigIntStats} s The attributes
 * @returns {object} The `descriptor-stat`
 */
function descriptorStat(s) {
  return {
    type: wasiTypeFromDirent(s),
    linkCount: s.nlink,
    size: s.size,
    dataAccessTimestamp: nsToDateTime(s.atimeNs),
    dataModificationTimestamp: nsToDateTime(s.mtimeNs),
    statusChangeTimestamp: nsToDateTime(s.ctimeNs),
  };
}

const NS_PER_SEC = 1_000_000_000n;
function nsToDateTime(ns) {
  const seconds = ns / NS_PER_SEC;
  const nanoseconds = Number(ns % NS_PER_SEC);
  return { seconds, nanoseconds };
}

function timestampToSec({ seconds, nanoseconds }) {
  return Number(seconds) + nanoseconds / 1e9;
}

/** Error code of `unlink-file-at` for a directory, which differs by host */
const UNLINK_DIRECTORY_ERROR =
  process.platform === "win32"
    ? "access"
    : process.platform === "darwin"
      ? "not-permitted"
      : "is-directory";

/** Host path of the Windows preopen that exposes every drive */
const UNBOUNDED_PREOPEN = "//";

/**
 * Pick the fields of file attributes that identify the file on this host
 *
 * @param {import("node:fs").BigIntStats} stats The attributes
 * @returns {{ dev: bigint, ino: bigint }} The file's device and inode
 */
function fileIdentity(stats) {
  return { dev: stats.dev, ino: stats.ino };
}

function stripTrailingSlash(path) {
  if (path === "/") {
    return "/";
  }
  return path.replace(/\/+$/, "");
}

/**
 * Symlinks followed while checking one path before it is reported as a loop,
 * the same limit Linux applies during path resolution
 */
const MAX_SYMLINKS_FOLLOWED = 40;

/** Separators between the components of a symlink's target */
const PATH_SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;

function isWithinPath(base, candidate) {
  const relative = nodePath.relative(base, candidate);
  return relative === "" || (!relative.startsWith("..") && !nodePath.isAbsolute(relative));
}

const preopenEntries = [];
export const preopens = {
  Descriptor,
  getDirectories: () => preopenEntries,
};

export const types = {
  Descriptor,
};

/**
 * Set the preopen table.
 *
 * @param {Record<string, string>} entries
 * @param {NodeFilesystemOptions} [options] Options of the new preopens and of
 *   every descriptor opened through them
 */
export function _setPreopens(entries, options: NodeFilesystemOptions = {}) {
  preopenEntries.length = 0;
  Object.entries(entries).forEach(([virtualPath, hostPreopen]) =>
    _addPreopen(virtualPath, hostPreopen, options),
  );
}

/**
 * Add a new preopen mapping.
 *
 * @param {string} virtualPath
 * @param {string} hostPreopen
 * @param {NodeFilesystemOptions} [options] Options of the new preopen and of
 *   every descriptor opened through it
 */
export function _addPreopen(virtualPath, hostPreopen, options: NodeFilesystemOptions = {}) {
  preopenEntries.push([descriptorCreatePreopen(hostPreopen, preopenEntries, options), virtualPath]);
}

/**
 * Create a preopen registry owned by one host. Child descriptors retain that
 * registry and the options its preopens were created with.
 */
export function createFilesystem(
  entries: Readonly<Record<string, string>>,
  options: NodeFilesystemOptions = {},
) {
  const registry: [Descriptor, string][] = [];
  for (const [guest, host] of Object.entries(entries)) {
    registry.push([descriptorCreatePreopen(host, registry, options), guest]);
  }
  return {
    types,
    preopens: {
      getDirectories: () =>
        registry.map(([descriptor, path]): [Descriptor, string] => [descriptor, path]),
    },
    dispose() {
      registry.length = 0;
    },
  };
}

// Name the descriptor in declarations returned by the per-host factory.
export type { Descriptor };
