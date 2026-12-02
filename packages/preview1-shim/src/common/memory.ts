import { encoder, Errno, fail, Filetype } from './abi.js';
import {
    type DirectoryNode,
    type FileHandle,
    type FileNode,
    type Node,
    realtime,
    type Stat,
    type SymlinkNode,
    type TimeChange,
} from './vfs.js';

/** Directory contents are copied into a new filesystem for each WASI instance. */
export interface Directory {
    [name: string]: string | Uint8Array | Directory;
}

abstract class Inode implements Node {
    links = 1n;
    atime = realtime();
    mtime = this.atime;
    ctime = this.atime;
    abstract readonly type: Filetype;

    constructor(
        readonly backend: MemoryFilesystem,
        readonly id = backend.id(),
    ) {}

    protected get length(): bigint {
        return 0n;
    }

    stat(): Stat {
        return {
            dev: 1n,
            ino: this.id,
            type: this.type,
            nlink: this.links,
            size: this.length,
            atime: this.atime,
            mtime: this.mtime,
            ctime: this.ctime,
        };
    }

    /** Record a change to contents or entries. */
    touch(): void {
        this.mtime = this.ctime = realtime();
        this.backend.onChange?.();
    }

    setTimes({ atime, mtime }: TimeChange): void {
        if (atime !== undefined) {
            this.atime = atime;
        }
        if (mtime !== undefined) {
            this.mtime = mtime;
        }
        if (atime !== undefined || mtime !== undefined) {
            this.ctime = realtime();
        }
    }

    same(other: Node): boolean {
        return other === this;
    }
}

export class MemorySymlink extends Inode implements SymlinkNode {
    readonly type = Filetype.Symlink;

    constructor(
        backend: MemoryFilesystem,
        readonly target: string,
    ) {
        super(backend);
    }

    protected override get length(): bigint {
        return BigInt(encoder.encode(this.target).length);
    }

    readlink(): string {
        return this.target;
    }
}

/** Keep capacity separate from logical size so append is amortized linear. */
export class MemoryFile extends Inode implements FileNode, FileHandle {
    readonly kind = 'file';
    readonly type = Filetype.Regular;
    private data: Uint8Array;
    private used: number;

    constructor(backend: MemoryFilesystem, data: Uint8Array = new Uint8Array()) {
        super(backend);
        this.data = data;
        this.used = data.length;
    }

    protected override get length(): bigint {
        return BigInt(this.used);
    }

    /** Every descriptor shares the file object. Offsets live in the descriptor. */
    open(_read: boolean, _write: boolean, truncate: boolean): FileHandle {
        if (truncate) {
            this.resize(0n);
        }
        return this;
    }

    contents(): Uint8Array {
        return this.data.slice(0, this.used);
    }

    size(): bigint {
        return BigInt(this.used);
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
            grown.set(this.data.subarray(0, this.used));
            this.data = grown;
        } else if (length < this.used) {
            // A later seek followed by a write must expose zeros in the hole.
            this.data.fill(0, length, this.used);
        }
        this.used = length;
        this.touch();
    }

    read(into: Uint8Array, offset: bigint): number {
        if (offset >= BigInt(this.used)) {
            return 0;
        }
        const start = Number(offset);
        const count = Math.min(into.length, this.used - start);
        into.set(this.data.subarray(start, start + count));
        this.atime = realtime();
        return count;
    }

    write(from: Uint8Array, offset: bigint): number {
        if (!from.length) {
            return 0;
        }
        const end = offset + BigInt(from.length);
        if (end > BigInt(this.used)) {
            this.resize(end);
        } else {
            this.touch();
        }
        this.data.set(from, Number(offset));
        return from.length;
    }

    sync(): void {}
    advise(): void {}
    close(): void {}
}

export class MemoryDirectory extends Inode implements DirectoryNode {
    readonly kind = 'directory';
    readonly type = Filetype.Directory;
    readonly entries = new Map<string, Inode>();

    constructor(
        backend: MemoryFilesystem,
        public parent?: MemoryDirectory,
    ) {
        super(backend);
    }

    lookup(name: string): Node | undefined {
        return this.entries.get(name);
    }

    verify(): void {}

    openDirectory(): DirectoryNode {
        return this;
    }

    listing(): [string, bigint, Filetype][] {
        return [
            ['.', this.id, this.type],
            ['..', (this.parent ?? this).id, Filetype.Directory],
            ...[...this.entries].map(
                ([name, node]) => [name, node.id, node.type] as [string, bigint, Filetype],
            ),
        ];
    }

    isEmpty(): boolean {
        return !this.entries.size;
    }

    exists(): boolean {
        return this.links > 0n;
    }

    contains(other: DirectoryNode): boolean {
        for (
            let dir: MemoryDirectory | undefined = other as MemoryDirectory;
            dir;
            dir = dir.parent
        ) {
            if (dir === this) {
                return true;
            }
        }
        return false;
    }

    private insert(name: string, node: Inode): void {
        this.entries.set(name, node);
        this.touch();
    }

    createFile(name: string): FileNode {
        const file = new MemoryFile(this.backend);
        this.insert(name, file);
        return file;
    }

    createDirectory(name: string): void {
        this.insert(name, new MemoryDirectory(this.backend, this));
    }

    createSymlink(name: string, target: string): void {
        this.insert(name, new MemorySymlink(this.backend, target));
    }

    link(name: string, node: Node): void {
        (node as Inode).links++;
        this.insert(name, node as Inode);
    }

    remove(name: string, node: Node): void {
        this.entries.delete(name);
        (node as Inode).links--;
        this.touch();
    }

    rename(name: string, node: Node, to: DirectoryNode, toName: string, replaced?: Node): void {
        const target = to as MemoryDirectory;
        if (replaced) {
            (replaced as Inode).links--;
        }
        if (node instanceof MemoryDirectory) {
            node.parent = target;
        }
        this.entries.delete(name);
        target.entries.set(toName, node as Inode);
        this.touch();
        target.touch();
    }

    sync(): void {}
    close(): void {}
}

/** One in-memory filesystem per WASI instance. Every preopened tree shares its inode numbers. */
export class MemoryFilesystem {
    private nextId = 1n;

    /** Called after any change to file contents or directory entries. */
    constructor(readonly onChange?: () => void) {}

    id(): bigint {
        return this.nextId++;
    }

    directory(contents: Directory, parent?: MemoryDirectory): MemoryDirectory {
        const directory = new MemoryDirectory(this, parent);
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
                          this,
                          typeof value === 'string' ? encoder.encode(value) : new Uint8Array(value),
                      )
                    : this.directory(value, directory);
            directory.entries.set(name, node);
        }
        return directory;
    }
}
