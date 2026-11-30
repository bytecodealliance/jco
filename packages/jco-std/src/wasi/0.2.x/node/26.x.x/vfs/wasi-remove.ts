import { systemError } from "../../24.x.x/errors/core.js";
import type { FsPath, FsRemoveOptions } from "../../24.x.x/fs/types.js";
import { path } from "./path.js";
import { directoryEntries } from "./wasi-directory.js";
import { text, wasiErrorCode } from "./wasi-errors.js";
import type { ResolvePath } from "./wasi-types.js";

/** Remove a directory bottom-up, treating symlinks as entries even during recursive removal. */
export function wasiRm(resolve: ResolvePath, value: FsPath, options: FsRemoveOptions) {
  const root = resolve(value);
  const retryable = ["busy", "not-empty", "not-permitted"];
  function remove(entry: string, child: boolean) {
    const { descriptor, local } = resolve({ tag: "text", val: entry });
    if (descriptor !== root.descriptor) {
      throw "busy";
    }
    try {
      if (descriptor.statAt({}, local).type !== "directory") {
        descriptor.unlinkFileAt(local);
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
      for (const item of directoryEntries(descriptor, local, false)) {
        remove(path.join(entry, item.name), true);
      }
      descriptor.removeDirectoryAt(local);
    } catch (error) {
      if (wasiErrorCode(error) !== "no-entry" || !(child || options.force)) {
        throw error;
      }
    }
  }
  for (let retries = 0; ; retries++) {
    try {
      remove(text(value), false);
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
