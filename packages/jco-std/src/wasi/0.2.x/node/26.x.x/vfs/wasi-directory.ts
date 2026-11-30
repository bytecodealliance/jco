import type { FsPath, FsDirectoryEntry } from "../../24.x.x/fs/types.js";
import type { Descriptor, DescriptorType, ResolvedPath, ResolvePath } from "./wasi-types.js";
import { path } from "./path.js";
import { fileType } from "./wasi-stats.js";
import { text, wasiErrorCode } from "./wasi-errors.js";

/** Close the stream before callers mutate or descend into the directory. */
export function readEntries(directory: Descriptor) {
  const stream = directory.readDirectory();
  try {
    const entries: { name: string; type: DescriptorType }[] = [];
    for (let entry = stream.readDirectoryEntry(); entry; entry = stream.readDirectoryEntry()) {
      entries.push(entry);
    }
    return entries;
  } finally {
    stream[Symbol.dispose]();
  }
}

export function directoryEntries(descriptor: Descriptor, local: string, symlinkFollow = true) {
  const directory = descriptor.openAt(
    { symlinkFollow },
    local,
    { directory: true },
    { read: true },
  );
  try {
    return readEntries(directory);
  } finally {
    directory[Symbol.dispose]();
  }
}

/** Read directory snapshots while disposing every owned stream and descriptor. */
export function createWasiReaddir(resolve: ResolvePath) {
  return function readdir(
    value: FsPath,
    recursive: boolean,
    withFileTypes: boolean,
  ): FsDirectoryEntry[] {
    const base = text(value);

    const result: FsDirectoryEntry[] = [];

    const pending = [base];
    while (pending.length) {
      const parentPath = pending.pop()!;

      const resolved = resolve({ tag: "text", val: parentPath });
      for (const entry of directoryEntries(resolved.descriptor, resolved.local)) {
        const childPath = path.join(parentPath, entry.name);
        result.push(
          withFileTypes
            ? {
                tag: "dirent",
                val: { name: entry.name, parentPath, fileType: fileType(entry.type) },
              }
            : { tag: "name", val: path.relative(base, childPath) },
        );
        if (recursive && entry.type === "directory") {
          pending.push(childPath);
        }
      }
    }
    return result;
  };
}

/** Create missing ancestors and return the first directory created, as Node mkdir does. */
export function makeDirectories(root: ResolvedPath, target: string): string | undefined {
  let current = ".";

  let first: string | undefined;
  for (const part of target.split("/").filter((part) => part && part !== ".")) {
    current = path.join(current, part);
    try {
      root.descriptor.createDirectoryAt(current);
      first ??= path.join(root.guestRoot, path.relative(root.directory, current));
    } catch (error) {
      if (
        wasiErrorCode(error) !== "exist" ||
        root.descriptor.statAt({ symlinkFollow: true }, current).type !== "directory"
      ) {
        throw error;
      }
    }
  }
  return first;
}
