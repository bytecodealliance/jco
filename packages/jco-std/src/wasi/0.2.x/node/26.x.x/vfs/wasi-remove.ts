import { systemError } from "../../24.x.x/errors/core.js";
import type { FsPath, FsRemoveOptions } from "../../24.x.x/fs/types.js";
import { path } from "./path.js";
import { readEntries } from "./wasi-directory.js";
import { text, wasiErrorCode } from "./wasi-errors.js";
import type { Descriptor, ResolvePath } from "./wasi-types.js";

/** Older preview2-shim hosts grant directory mutations implicitly and reject the explicit flag. */
function openForRemoval(parent: Descriptor, local: string) {
  try {
    return parent.openAt({}, local, { directory: true }, { read: true, mutateDirectory: true });
  } catch (error) {
    if (wasiErrorCode(error) !== "unsupported") {
      throw error;
    }
    return parent.openAt({}, local, { directory: true }, { read: true });
  }
}

/** Remove a directory bottom-up, treating symlinks as entries even during recursive removal. */
export function wasiRm(resolve: ResolvePath, value: FsPath, options: FsRemoveOptions) {
  const root = resolve(value);
  const retryable = ["busy", "not-empty", "not-permitted"];
  function remove(parent: Descriptor, local: string, entry: string, child: boolean) {
    try {
      if (parent.statAt({}, local).type !== "directory") {
        parent.unlinkFileAt(local);
        return;
      }
      if (!options.recursive) {
        throw systemError({
          code: "ERR_FS_EISDIR",
          syscall: "rm",
          path: entry,
          message: "Path is a directory",
        });
      }
      // The preopen itself has no removable directory entry in its own namespace.
      if (local === ".") {
        throw "busy";
      }
      try {
        parent.removeDirectoryAt(local);
        return;
      } catch (error) {
        if (!["not-empty", "exist"].includes(wasiErrorCode(error) ?? "")) {
          throw error;
        }
      }

      // Address children through the opened directory even if another process renames it.
      const directory = openForRemoval(parent, local);
      try {
        for (const item of readEntries(directory)) {
          const name = path.join(entry, item.name);
          if (resolve({ tag: "text", val: name }).descriptor !== root.descriptor) {
            throw "busy";
          }
          remove(directory, item.name, name, true);
        }
      } finally {
        directory[Symbol.dispose]();
      }
      parent.removeDirectoryAt(local);
    } catch (error) {
      if (wasiErrorCode(error) !== "no-entry" || !(child || options.force)) {
        throw error;
      }
    }
  }
  for (let retries = 0; ; retries++) {
    try {
      remove(root.descriptor, root.local, text(value), false);
      return;
    } catch (error) {
      if (
        !options.recursive ||
        retries >= options.maxRetries ||
        !retryable.includes(wasiErrorCode(error) ?? "")
      ) {
        throw error;
      }
      const delay = (retries + 1) * options.retryDelay;
      if (
        delay > 0 &&
        typeof SharedArrayBuffer !== "undefined" &&
        typeof Atomics !== "undefined" &&
        typeof Atomics.wait === "function"
      ) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        } catch (error) {
          // Some realms expose Atomics but disallow blocking on the main thread.
          if (!(error instanceof TypeError)) {
            throw error;
          }
        }
      }
    }
  }
}
