import { Errno, fail, Filetype } from './abi.js';

/** A filestat record in host-independent form. Times are nanoseconds since the Unix epoch. */
export interface Stat {
    dev: bigint;
    ino: bigint;
    type: Filetype;
    nlink: bigint;
    size: bigint;
    atime: bigint;
    mtime: bigint;
    ctime: bigint;
}

/** Times to store, after `*_NOW` flags are resolved. An omitted time keeps its current value. */
export interface TimeChange {
    atime?: bigint;
    mtime?: bigint;
}

/** One filesystem object as found by a lookup, without following a final symlink. */
export interface Node {
    readonly type: Filetype;
    /** Identifies the backend. Links and renames cannot cross backends. */
    readonly backend: object;
    stat(): Stat;
    setTimes(change: TimeChange): void;
    /** Whether both values name the same underlying object, as hard links do. */
    same(other: Node): boolean;
}

export interface SymlinkNode extends Node {
    readonly type: Filetype.Symlink;
    readlink(): string;
}

/** An open regular file, device or other non-directory object. */
export interface FileHandle {
    readonly kind: 'file';
    readonly type: Filetype;
    read(into: Uint8Array, offset: bigint): number;
    write(from: Uint8Array, offset: bigint): number;
    size(): bigint;
    resize(size: bigint): void;
    stat(): Stat;
    setTimes(change: TimeChange): void;
    sync(dataOnly: boolean): void;
    advise(offset: bigint, length: bigint, advice: number): void;
    close(): void;
}

export interface FileNode extends Node {
    open(read: boolean, write: boolean, truncate: boolean): FileHandle;
}

/**
 * A directory. Every mutation names a single entry of this directory, so path resolution,
 * confinement and error precedence are shared by every backend.
 */
export interface DirectoryNode extends Node {
    readonly kind: 'directory';
    readonly type: Filetype.Directory;
    /** Find an entry without following a symlink. */
    lookup(name: string): Node | undefined;
    /** Fail with `ENOTCAPABLE` when this directory's own location can no longer be trusted. */
    verify(): void;
    /** The directory as held by a new descriptor, pinned to its current location. */
    openDirectory(): DirectoryNode;
    /** Entries for `fd_readdir`, beginning with `.` and `..`. */
    listing(): [name: string, ino: bigint, type: Filetype][];
    isEmpty(): boolean;
    /** False once this directory was removed. A removed directory cannot gain entries. */
    exists(): boolean;
    /** Whether `other` is this directory or lies below it. */
    contains(other: DirectoryNode): boolean;
    createFile(name: string): FileNode;
    createDirectory(name: string): void;
    createSymlink(name: string, target: string): void;
    link(name: string, node: Node): void;
    remove(name: string, node: Node): void;
    rename(name: string, node: Node, to: DirectoryNode, toName: string, replaced?: Node): void;
    sync(): void;
    close(): void;
}

export function isDirectory(node: Node | undefined): node is DirectoryNode {
    return node?.type === Filetype.Directory;
}

export function isSymlink(node: Node | undefined): node is SymlinkNode {
    return node?.type === Filetype.Symlink;
}

export function realtime(): bigint {
    return BigInt(Date.now()) * 1_000_000n;
}

/** Validate `fstflags` and resolve the `*_NOW` flags against one clock reading. */
export function timeChange(atime: bigint, mtime: bigint, flags: number): TimeChange {
    if (flags & ~15 || (flags & 3) === 3 || (flags & 12) === 12) {
        fail(Errno.Inval);
    }
    const now = realtime();
    const change: TimeChange = {};
    if (flags & 3) {
        change.atime = flags & 2 ? now : BigInt.asUintN(64, atime);
    }
    if (flags & 12) {
        change.mtime = flags & 8 ? now : BigInt.asUintN(64, mtime);
    }
    return change;
}

export interface Location {
    parent: DirectoryNode;
    name: string;
    node?: Node;
}

const MAX_SYMLINKS = 40;

/**
 * Resolve `path` beneath `root` one entry at a time. `..` and symlink targets may not climb above
 * `root`, and absolute paths or symlink targets are rejected. The resulting location is used for a
 * single-entry operation, so no backend ever receives a path that could lead elsewhere.
 */
export function resolve(
    root: DirectoryNode,
    path: string,
    follow: boolean,
    create = false,
): Location {
    if (path.startsWith('/')) {
        fail(Errno.Notcapable);
    }
    root.verify();
    const stack = [root];
    const pending = path.split('/').reverse();
    let followed = 0;
    while (pending.length) {
        const parent = stack[stack.length - 1];
        const name = pending.pop()!;
        if (!name || name === '.') {
            continue;
        }
        if (name === '..') {
            if (stack.length === 1) {
                fail(Errno.Notcapable);
            }
            stack.pop();
            continue;
        }
        const node = parent.lookup(name);
        if (!node) {
            if (create && !pending.length) {
                return { parent, name };
            }
            fail(Errno.Noent);
        }
        if (isSymlink(node) && (follow || pending.length)) {
            if (++followed > MAX_SYMLINKS) {
                fail(Errno.Loop);
            }
            const target = node.readlink();
            if (target.startsWith('/')) {
                fail(Errno.Notcapable);
            }
            for (const segment of target.split('/').reverse()) {
                pending.push(segment);
            }
            continue;
        }
        if (!pending.length) {
            return { parent, name, node };
        }
        if (!isDirectory(node)) {
            fail(Errno.Notdir);
        }
        stack.push(node);
    }
    const directory = stack[stack.length - 1];
    return { parent: directory, name: '', node: directory };
}

export interface EntryOptions {
    /** Accept a trailing slash on a missing entry, as mkdir and directory renames do. */
    directorySlash?: boolean;
    /** Errors for a final `.` or `..`, which name a directory rather than an entry in it. */
    dot?: Errno;
    dotdot?: Errno;
}

/** Resolve a directory entry for a mutation without dereferencing its final symlink. */
export function entryAt(
    root: DirectoryNode,
    path: string,
    { directorySlash = false, dot = Errno.Busy, dotdot = dot }: EntryOptions = {},
): Location {
    if (path.startsWith('/')) {
        fail(Errno.Notcapable);
    }
    const trimmed = path.replace(/\/+$/, '');
    const location = resolve(root, trimmed, false, true);
    if (!location.name) {
        fail(trimmed.slice(trimmed.lastIndexOf('/') + 1) === '..' ? dotdot : dot);
    }
    // A removed directory stays usable through open descriptors but cannot gain entries.
    if (!location.parent.exists()) {
        fail(Errno.Noent);
    }
    if (trimmed.length !== path.length && !isDirectory(location.node)) {
        if (location.node) {
            fail(Errno.Notdir);
        }
        if (!directorySlash) {
            fail(Errno.Noent);
        }
    }
    return location;
}
