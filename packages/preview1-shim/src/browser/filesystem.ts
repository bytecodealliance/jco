import { encoder, Errno, fail, Filetype } from './abi.js';

/** Directory contents are copied into a new filesystem for each WASI instance. */
export interface Directory {
    [name: string]: string | Uint8Array | Directory;
}

export function realtime(): bigint {
    return BigInt(Date.now()) * 1_000_000n;
}

export class Inode {
    links = 1n;
    atime = realtime();
    mtime = this.atime;
    ctime = this.atime;

    constructor(
        readonly id: bigint,
        readonly type: Filetype,
    ) {}

    get size(): number {
        return 0;
    }

    touch(): void {
        this.mtime = this.ctime = realtime();
    }

    setTimes(atime: bigint, mtime: bigint, flags: number): void {
        if (flags & ~15 || (flags & 3) === 3 || (flags & 12) === 12) {
            fail(Errno.Inval);
        }
        const now = realtime();
        if (flags & 3) {
            this.atime = flags & 2 ? now : BigInt.asUintN(64, atime);
        }
        if (flags & 12) {
            this.mtime = flags & 8 ? now : BigInt.asUintN(64, mtime);
        }
        if (flags) {
            this.ctime = now;
        }
    }
}

export class MemoryDirectory extends Inode {
    readonly entries = new Map<string, Inode>();
    constructor(
        id: bigint,
        public parent?: MemoryDirectory,
    ) {
        super(id, Filetype.Directory);
    }
}

export class Symlink extends Inode {
    constructor(
        id: bigint,
        readonly target: string,
    ) {
        super(id, Filetype.Symlink);
    }
    override get size(): number {
        return encoder.encode(this.target).length;
    }
}

/** Keep capacity separate from logical size so append is amortized linear. */
export class MemoryFile extends Inode {
    private data: Uint8Array;
    private length: number;

    constructor(id: bigint, data: Uint8Array = new Uint8Array()) {
        super(id, Filetype.Regular);
        this.data = data;
        this.length = data.length;
    }

    override get size(): number {
        return this.length;
    }

    contents(): Uint8Array {
        return this.data.slice(0, this.length);
    }

    resize(size: bigint): void {
        if (size < 0n || size > 0xffff_ffffn) {
            fail(Errno.Fbig);
        }
        const length = Number(size);
        if (length > this.data.length) {
            const capacity = Math.max(length, Math.min(this.data.length * 2, 0xffff_ffff));
            let grown: Uint8Array;
            try {
                grown = new Uint8Array(capacity);
            } catch {
                return fail(Errno.Nomem);
            }
            grown.set(this.data.subarray(0, this.length));
            this.data = grown;
        } else if (length < this.length) {
            // A later seek followed by a write must expose zeros in the hole.
            this.data.fill(0, length, this.length);
        }
        this.length = length;
        this.touch();
    }

    read(into: Uint8Array, offset: bigint): number {
        if (offset >= BigInt(this.length)) {
            return 0;
        }
        const start = Number(offset);
        const count = Math.min(into.length, this.length - start);
        into.set(this.data.subarray(start, start + count));
        this.atime = realtime();
        return count;
    }

    write(from: Uint8Array, offset: bigint): void {
        if (!from.length) {
            return;
        }
        const end = offset + BigInt(from.length);
        if (end > BigInt(this.length)) {
            this.resize(end);
        } else {
            this.touch();
        }
        this.data.set(from, Number(offset));
    }
}

interface Location {
    parent: MemoryDirectory;
    name: string;
    node?: Inode;
}

/** Each lookup starts at its directory descriptor. Symlinks share that traversal's root. */
export function resolve(
    root: MemoryDirectory,
    path: string,
    follow: boolean,
    create = false,
): Location {
    if (path.startsWith('/')) {
        fail(Errno.Notcapable);
    }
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
        const node = parent.entries.get(name);
        if (!node) {
            if (create && !pending.length) {
                return { parent, name };
            }
            fail(Errno.Noent);
        }
        if (node instanceof Symlink && (follow || pending.length)) {
            if (++followed > 40) {
                fail(Errno.Loop);
            }
            if (node.target.startsWith('/')) {
                fail(Errno.Notcapable);
            }
            for (const segment of node.target.split('/').reverse()) {
                pending.push(segment);
            }
            continue;
        }
        if (!pending.length) {
            return { parent, name, node };
        }
        if (!(node instanceof MemoryDirectory)) {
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
    root: MemoryDirectory,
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
    if (!location.parent.links) {
        fail(Errno.Noent);
    }
    if (trimmed.length !== path.length && !(location.node instanceof MemoryDirectory)) {
        if (location.node) {
            fail(Errno.Notdir);
        }
        if (!directorySlash) {
            fail(Errno.Noent);
        }
    }
    return location;
}

export class MemoryFilesystem {
    private nextId = 1n;
    id(): bigint {
        return this.nextId++;
    }

    directory(contents: Directory, parent?: MemoryDirectory): MemoryDirectory {
        const directory = new MemoryDirectory(this.id(), parent);
        for (const [name, value] of Object.entries(contents)) {
            if (
                !name ||
                name === '.' ||
                name === '..' ||
                name.includes('/') ||
                name.includes('\0')
            ) {
                throw new TypeError(`invalid preopen entry name: ${name}`);
            }
            const node =
                typeof value === 'string' || value instanceof Uint8Array
                    ? new MemoryFile(
                          this.id(),
                          typeof value === 'string' ? encoder.encode(value) : new Uint8Array(value),
                      )
                    : this.directory(value, directory);
            directory.entries.set(name, node);
        }
        return directory;
    }
}

/** Moving a directory into any descendant would create a directory cycle. */
export function containsDirectory(root: MemoryDirectory, target: MemoryDirectory): boolean {
    for (let dir: MemoryDirectory | undefined = target; dir; dir = dir.parent) {
        if (dir === root) {
            return true;
        }
    }
    return false;
}
