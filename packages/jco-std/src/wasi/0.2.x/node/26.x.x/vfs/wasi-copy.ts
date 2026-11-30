import { systemError } from "../../24.x.x/errors/core.js";
import type { FsCopyOptions, FsPath } from "../../24.x.x/fs/types.js";
import { directoryEntries, makeDirectories } from "./wasi-directory.js";
import { wasiErrorCode } from "./wasi-errors.js";
import { path } from "./path.js";
import { realpathWithin } from "./wasi-paths.js";
import type { DescriptorStat, ResolvedPath, ResolvePath } from "./wasi-types.js";

function cpError(code: string, message: string, source: string, dest: string): Error {
  return systemError({
    code,
    syscall: "cp",
    path: source,
    dest,
    message: `${message}: '${source}' -> '${dest}'`,
  });
}

function identity(root: ResolvedPath, follow: boolean, local = root.local): string {
  const { upper, lower } = root.descriptor.metadataHashAt({ symlinkFollow: follow }, local);
  return `${upper}:${lower}`;
}

/** Check existing ancestors before creating even the first missing destination directory. */
function checkDestination(source: ResolvedPath, dest: ResolvedPath, sourceId: string) {
  let parent = path.dirname(dest.local);
  for (;;) {
    try {
      const resolved = realpathWithin({ descriptor: dest.descriptor, directory: "." }, parent);
      let ancestor = resolved || ".";
      for (;;) {
        if (identity(dest, true, ancestor) === sourceId) {
          throw cpError(
            "ERR_FS_CP_EINVAL",
            "Cannot copy a directory into itself",
            source.local,
            dest.local,
          );
        }
        if (ancestor === ".") {
          return;
        }
        ancestor = path.dirname(ancestor);
      }
    } catch (error) {
      if (wasiErrorCode(error) !== "no-entry" || parent === ".") {
        throw error;
      }
      parent = path.dirname(parent);
    }
  }
}

/** Copy a file in bounded chunks. The destination must be a fresh directory entry. */
function copyContents(source: ResolvedPath, dest: ResolvedPath) {
  const input = source.descriptor.openAt({ symlinkFollow: true }, source.local, {}, { read: true });
  try {
    const output = dest.descriptor.openAt(
      {},
      dest.local,
      { create: true, exclusive: true },
      { write: true },
    );
    try {
      let position = 0n;
      for (;;) {
        const [data, eof] = input.read(65536n, position);
        let offset = 0;
        while (offset < data.length) {
          const count = output.write(data.subarray(offset), position + BigInt(offset));
          if (!count) {
            throw "io";
          }
          offset += Number(count);
        }
        position += BigInt(data.length);
        if (eof || !data.length) {
          break;
        }
      }
    } finally {
      output[Symbol.dispose]();
    }
  } finally {
    input[Symbol.dispose]();
  }
}

/** Copy through guest mount resolution, checking aliases before replacing any existing entry. */
export function wasiCp(
  resolve: ResolvePath,
  sourcePath: FsPath,
  destinationPath: FsPath,
  options: FsCopyOptions,
) {
  const source = resolve(sourcePath);
  const dest = resolve(destinationPath);
  function guestName(root: ResolvedPath) {
    return path.join(root.guestRoot, path.relative(root.directory, root.local));
  }
  const directories = new Set<string>();
  const sourceName = guestName(source);
  const destName = guestName(dest);

  function copy(from: ResolvedPath, to: ResolvedPath, first: boolean) {
    const flags = { symlinkFollow: options.dereference };
    const stat = from.descriptor.statAt(flags, from.local);
    const sourceId = identity(from, options.dereference);
    // Another preopen can expose a subtree of the source under an unrelated guest path.
    if (!first && stat.type === "directory" && sourceId === identity(dest, true)) {
      throw cpError(
        "ERR_FS_CP_EINVAL",
        "Cannot copy the destination into itself",
        sourceName,
        destName,
      );
    }
    let existing: DescriptorStat | undefined;
    try {
      existing = to.descriptor.statAt(flags, to.local);
    } catch (error) {
      if (wasiErrorCode(error) !== "no-entry") {
        throw error;
      }
    }
    if (existing && sourceId === identity(to, options.dereference)) {
      throw cpError(
        "ERR_FS_CP_EINVAL",
        "Source and destination are the same",
        sourceName,
        destName,
      );
    }
    if (existing && (existing.type === "directory") !== (stat.type === "directory")) {
      const code =
        stat.type === "directory" ? "ERR_FS_CP_DIR_TO_NON_DIR" : "ERR_FS_CP_NON_DIR_TO_DIR";
      throw cpError(code, "Source and destination types differ", sourceName, destName);
    }
    if (stat.type === "directory") {
      if (!options.recursive) {
        throw cpError("ERR_FS_EISDIR", "Recursive copy required", sourceName, destName);
      }
      if (directories.has(sourceId)) {
        throw cpError("ELOOP", "Circular directory link", sourceName, destName);
      }
      if (first || options.dereference) {
        checkDestination(from, to, sourceId);
      }
    }
    if (first && !existing) {
      makeDirectories(to, path.dirname(to.local));
    }
    if (stat.type === "directory") {
      if (!existing) {
        to.descriptor.createDirectoryAt(to.local);
      }
      directories.add(sourceId);
      for (const entry of directoryEntries(from.descriptor, from.local, options.dereference)) {
        const child = (root: ResolvedPath) =>
          resolve({ tag: "text", val: path.join(guestName(root), entry.name) });
        copy(child(from), child(to), false);
      }
      directories.delete(sourceId);
      return;
    }
    if (stat.type !== "symbolic-link" && stat.type !== "regular-file") {
      throw cpError("ERR_FS_CP_UNKNOWN", `Cannot copy ${stat.type}`, sourceName, destName);
    }
    if (existing && !options.force) {
      if (options.errorOnExist) {
        throw cpError("ERR_FS_CP_EEXIST", "Destination exists", sourceName, destName);
      }
      return;
    }
    if (stat.type === "symbolic-link") {
      let target = from.descriptor.readlinkAt(from.local);
      if (!options.verbatimSymlinks) {
        const resolved = resolve({
          tag: "text",
          val: path.resolve(path.dirname(guestName(from)), target),
        });
        if (resolved.descriptor !== to.descriptor) {
          throw "cross-device";
        }
        target = path.relative(path.dirname(to.local), resolved.local) || ".";
      }
      if (existing) {
        to.descriptor.unlinkFileAt(to.local);
      }
      to.descriptor.symlinkAt(target, to.local);
      return;
    }
    if (existing) {
      to.descriptor.unlinkFileAt(to.local);
    }
    copyContents(from, to);
    if (options.preserveTimestamps && stat.dataAccessTimestamp && stat.dataModificationTimestamp) {
      to.descriptor.setTimesAt(
        {},
        to.local,
        { tag: "timestamp", val: stat.dataAccessTimestamp },
        { tag: "timestamp", val: stat.dataModificationTimestamp },
      );
    }
  }
  copy(source, dest, true);
}
