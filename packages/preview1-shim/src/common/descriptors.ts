import {
    checkRights,
    directoryRights,
    encoder,
    Errno,
    fail,
    fileRights,
    Filetype,
    GuestMemory,
    rights,
    WasiError,
} from './abi.js';
import {
    type DirectoryNode,
    type FileHandle,
    type FileNode,
    isDirectory,
    realtime,
    resolve,
    type Stat,
    type TimeChange,
} from './vfs.js';

/** Byte-oriented standard I/O. Hosts supply these for descriptors 0, 1 and 2. */
export interface DeviceIO {
    /** Read at the descriptor's offset. Zero means end of input. */
    read?(into: Uint8Array, offset: bigint): number;
    /** Receives a view borrowed from guest memory for the duration of the call. */
    write?(bytes: Uint8Array): void;
    /** Bytes ready to read, for poll_oneoff. Unknown availability reports zero. */
    available?(offset: bigint): bigint;
    /** Emit anything held back, such as an unterminated console line. */
    flush?(): void;
}

/** A finite byte stream. Reads after the last byte succeed with zero bytes. */
export function bytesInput(data: Uint8Array): DeviceIO {
    return {
        read(into, offset) {
            const chunk = data.subarray(Number(offset), Number(offset) + into.length);
            into.set(chunk);
            return chunk.length;
        },
        available: (offset) => BigInt(data.length) - offset,
    };
}

export class Device {
    readonly kind = 'device';
    readonly type = Filetype.Character;
    private atime = realtime();
    private mtime = this.atime;
    private ctime = this.atime;

    constructor(
        readonly ino: bigint,
        readonly io: DeviceIO,
    ) {}

    stat(): Stat {
        return {
            dev: 0n,
            ino: this.ino,
            type: this.type,
            nlink: 1n,
            size: 0n,
            atime: this.atime,
            mtime: this.mtime,
            ctime: this.ctime,
        };
    }

    setTimes({ atime, mtime }: TimeChange): void {
        this.atime = atime ?? this.atime;
        this.mtime = mtime ?? this.mtime;
        this.ctime = realtime();
    }
}

export type Opened = DirectoryNode | FileHandle | Device;

export class Descriptor {
    entries?: [name: string, ino: bigint, type: Filetype][];
    offset = 0n;
    constructor(
        readonly node: Opened,
        public base: bigint,
        public inheriting = 0n,
        public flags = 0,
        readonly mount?: Uint8Array,
    ) {}
}

/** Host-facing failures follow Node's fs errors: a `code` property and a message naming it. */
const readErrors = new Map<Errno, [code: string, reason: string]>([
    [Errno.Noent, ['ENOENT', 'no such file or directory']],
    [Errno.Notdir, ['ENOTDIR', 'not a directory']],
    [Errno.Isdir, ['EISDIR', 'not a regular file']],
    [Errno.Loop, ['ELOOP', 'too many symbolic links']],
    [Errno.Notcapable, ['ENOTCAPABLE', 'path leaves the mount']],
    [Errno.Acces, ['EACCES', 'permission denied']],
]);

function hostError(code: string, reason: string): Error & { code: string } {
    return Object.assign(new Error(`${code}: ${reason}`), { code });
}

function readAll(file: FileHandle): Uint8Array {
    const size = file.size();
    if (size > 0xffff_ffffn) {
        fail(Errno.Fbig);
    }
    const bytes = new Uint8Array(Number(size));
    let used = 0;
    while (used < bytes.length) {
        const count = file.read(bytes.subarray(used), BigInt(used));
        if (!count) {
            break;
        }
        used += count;
    }
    return used === bytes.length ? bytes : bytes.slice(0, used);
}

/** Guest descriptors have independent offsets and rights, including after reopening a file. */
export class DescriptorTable {
    private readonly mounts = new Map<string, DirectoryNode>();
    private readonly descriptors = new Map<number, Descriptor>();
    private next = 0;

    constructor(
        stdio: readonly [Device, Device, Device],
        mounts: Iterable<[string, DirectoryNode]>,
    ) {
        const common = rights.stat | rights.setFlags | rights.poll;
        this.add(new Descriptor(stdio[0], common | rights.read));
        this.add(new Descriptor(stdio[1], common | rights.write));
        this.add(new Descriptor(stdio[2], common | rights.write));
        for (const [mount, root] of mounts) {
            this.mounts.set(mount, root);
            this.add(
                new Descriptor(
                    root,
                    directoryRights,
                    directoryRights | fileRights,
                    0,
                    encoder.encode(mount),
                ),
            );
        }
    }

    readFile(mount: string, path: string): Uint8Array {
        const root = this.mounts.get(mount);
        if (!root) {
            throw hostError('ENOENT', `no preopen is mounted at ${JSON.stringify(mount)}`);
        }
        try {
            const { node } = resolve(root, path || fail(Errno.Noent), true);
            if (isDirectory(node) || !node || !('open' in node)) {
                return fail(Errno.Isdir);
            }
            const file = (node as FileNode).open(true, false, false);
            try {
                return readAll(file);
            } finally {
                file.close();
            }
        } catch (error) {
            if (!(error instanceof WasiError)) {
                throw error;
            }
            const [code, reason] = readErrors.get(error.errno) ?? [
                'EIO',
                `WASI errno ${error.errno}`,
            ];
            throw hostError(
                code,
                `${reason}, readFile ${JSON.stringify(mount)} ${JSON.stringify(path)}`,
            );
        }
    }

    add(descriptor: Descriptor): number {
        while (this.descriptors.has(this.next)) {
            this.next++;
        }
        if (this.next > 0xffff_ffff) {
            fail(Errno.Overflow);
        }
        const fd = this.next++;
        this.descriptors.set(fd, descriptor);
        return fd;
    }

    get(fd: number, required = 0n): Descriptor {
        const descriptor = this.descriptors.get(fd >>> 0);
        if (!descriptor) {
            fail(Errno.Badf);
        }
        checkRights(descriptor.base, required);
        return descriptor;
    }

    directory(fd: number, required: bigint): DirectoryNode {
        const { node } = this.get(fd, required);
        if (node.kind !== 'directory') {
            fail(Errno.Notdir);
        }
        return node;
    }

    close(fd: number): void {
        const { node } = this.get(fd);
        this.descriptors.delete(fd >>> 0);
        this.next = Math.min(this.next, fd >>> 0);
        if (node.kind === 'device') {
            node.io.flush?.();
        } else {
            node.close();
        }
    }

    renumber(from: number, to: number): void {
        const descriptor = this.get(from);
        if (from === to) {
            return;
        }
        this.close(to);
        this.descriptors.set(to >>> 0, descriptor);
        this.descriptors.delete(from >>> 0);
        this.next = Math.min(this.next, from >>> 0);
    }

    flush(): void {
        for (const { node } of this.descriptors.values()) {
            if (node.kind === 'device') {
                node.io.flush?.();
            }
        }
    }

    /** Release host resources held by open files once a command has exited. */
    closeFiles(): void {
        for (const [fd, { node }] of this.descriptors) {
            if (node.kind === 'file') {
                this.descriptors.delete(fd);
                node.close();
            }
        }
    }
}

function transfer(
    descriptor: Descriptor,
    bytes: Uint8Array,
    offset: bigint,
    write: boolean,
): number {
    const { node } = descriptor;
    if (node.kind === 'file') {
        return write ? node.write(bytes, offset) : node.read(bytes, offset);
    }
    if (node.kind === 'directory') {
        return fail(Errno.Isdir);
    }
    if (write && node.io.write) {
        const count = bytes.length;
        node.io.write(bytes);
        return count;
    }
    if (!write && node.io.read) {
        return node.io.read(bytes, offset);
    }
    return fail(Errno.Badf);
}

/** Validate the whole iovec table before transferring bytes. The one-vector path allocates no table. */
export function transferVectors(
    memory: GuestMemory,
    table: DescriptorTable,
    write: boolean,
    fd: number,
    iovs: number,
    count: number,
    result: number,
    position?: bigint,
): number {
    const required = write ? rights.write : rights.read;
    const descriptor = table.get(fd, position === undefined ? required : required | rights.seek);
    result = memory.range(result, 4);
    count >>>= 0;
    iovs = memory.range(iovs, count * 8);
    let offset = position === undefined ? descriptor.offset : BigInt.asUintN(64, position);
    if (
        write &&
        position === undefined &&
        descriptor.flags & 1 &&
        descriptor.node.kind === 'file'
    ) {
        offset = descriptor.node.size();
    }

    // Snapshot multi-vector metadata: read buffers may overlap the table, and host sinks can grow memory.
    const vectors = count > 1 ? new Uint32Array(count * 2) : undefined;
    let pointer = 0;
    let length = 0;
    let capacity = 0;
    for (let index = 0; index < count; index++) {
        pointer = memory.view.getUint32(iovs + index * 8, true);
        length = memory.view.getUint32(iovs + index * 8 + 4, true);
        memory.range(pointer, length);
        capacity += length;
        if (capacity > 0xffff_ffff) {
            fail(Errno.Overflow);
        }
        if (vectors) {
            vectors[index * 2] = pointer;
            vectors[index * 2 + 1] = length;
        }
    }
    let total = 0;
    for (let index = 0; index < count; index++) {
        if (vectors) {
            pointer = vectors[index * 2];
            length = vectors[index * 2 + 1];
        }
        if (length === 0) {
            continue;
        }
        let moved: number;
        try {
            moved = transfer(
                descriptor,
                memory.bytes.subarray(pointer, pointer + length),
                offset,
                write,
            );
        } catch (error) {
            // Report a completed prefix when a later file operation cannot make progress.
            if (total && error instanceof WasiError) {
                break;
            }
            throw error;
        }
        offset += BigInt(moved);
        total += moved;
        if (position === undefined) {
            descriptor.offset = offset;
        }
        if (descriptor.node.kind === 'device' && write) {
            memory.refresh();
        }
        if (moved < length) {
            break;
        }
    }
    memory.view.setUint32(result, total, true);
    return Errno.Success;
}
