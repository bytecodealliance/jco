import type { FsStats, FsNumeric, FsFileType } from "../../24.x.x/fs/types.js";
import type { Datetime, DescriptorStat, DescriptorType } from "./wasi-types.js";

export function fileType(type: DescriptorType): FsFileType {
  switch (type) {
    case "regular-file":
      return "file";
    case "symbolic-link":
      return "symlink";
    case "block-device":
      return "block";
    case "character-device":
      return "character";
    default:
      return type;
  }
}

/** Computes a 32-bit FNV-1a hash of a string. */
function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Synthesizes a `dev`/`ino` pair from a resolved guest path.
 *
 * `wasi:filesystem@0.2.12` has no device or inode numbers. The same path always gives the same
 * pair, and different paths give different pairs. Hardlinks are not detected.
 */
export function fileIdentity(guestRoot: string, local: string): { dev: number; ino: number } {
  return { dev: fnv1a(guestRoot), ino: fnv1a(`${guestRoot}\u0000${local}`) };
}

export function wasiStats(
  stat: DescriptorStat,
  bigint: boolean,
  identity?: { dev: number; ino: number },
): FsStats {
  const numeric = (value: number | bigint): FsNumeric =>
    bigint ? { tag: "bigint", val: BigInt(value) } : { tag: "number", val: Number(value) };
  const nanos = (value?: Datetime): bigint =>
    value ? value.seconds * 1_000_000_000n + BigInt(value.nanoseconds) : 0n;
  const millis = (value?: Datetime): FsNumeric =>
    bigint ? numeric(nanos(value) / 1_000_000n) : numeric(Number(nanos(value)) / 1e6);
  const mode =
    stat.type === "directory" ? 0o40755 : stat.type === "symbolic-link" ? 0o120777 : 0o100644;
  return {
    dev: numeric(identity?.dev ?? 0),
    ino: numeric(identity?.ino ?? 0),
    mode: numeric(mode),
    nlink: numeric(stat.linkCount),
    uid: numeric(0),
    gid: numeric(0),
    rdev: numeric(0),
    size: numeric(stat.size),
    blksize: numeric(4096),
    blocks: numeric((stat.size + 511n) / 512n),
    atimeMs: millis(stat.dataAccessTimestamp),
    mtimeMs: millis(stat.dataModificationTimestamp),
    ctimeMs: millis(stat.statusChangeTimestamp),
    birthtimeMs: numeric(0),
    atimeNs: bigint ? nanos(stat.dataAccessTimestamp) : undefined,
    mtimeNs: bigint ? nanos(stat.dataModificationTimestamp) : undefined,
    ctimeNs: bigint ? nanos(stat.statusChangeTimestamp) : undefined,
    birthtimeNs: bigint ? 0n : undefined,
    fileType: fileType(stat.type),
  };
}
