import {
    checkRights,
    decodable,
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
    type Directory,
    Inode,
    MemoryDirectory,
    MemoryFile,
    MemoryFilesystem,
    resolve,
} from './filesystem.js';

export interface WASIOptions {
    args?: readonly string[];
    env?: Readonly<Record<string, string>>;
    /** Map guest mount names to nested directories. Strings are UTF-8 file contents. */
    preopens?: Readonly<Record<string, Directory>>;
    /** A finite byte stream. Reads after the last byte succeed with zero bytes. */
    stdin?: Uint8Array;
    /** Receives a borrowed view synchronously. Copy to retain it after returning. */
    stdout?: (bytes: Uint8Array) => void;
    stderr?: (bytes: Uint8Array) => void;
}

/** Console methods print whole lines, while a single UTF-8 sequence can span WASI writes. */
function consoleSink(print: (line: string) => void) {
    const decoder = new TextDecoder();
    let pending = '';
    return {
        write(bytes: Uint8Array) {
            const text = decoder.decode(decodable(bytes), { stream: true });
            let start = 0;
            for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
                print(pending + text.slice(start, end));
                pending = '';
                start = end + 1;
            }
            pending += text.slice(start);
        },
        flush() {
            pending += decoder.decode();
            if (pending) {
                print(pending);
            }
            pending = '';
        },
    };
}

/** Host-facing failures follow Node's fs errors: a `code` property and a message naming it. */
const readErrors = new Map<Errno, [code: string, reason: string]>([
    [Errno.Noent, ['ENOENT', 'no such file or directory']],
    [Errno.Notdir, ['ENOTDIR', 'not a directory']],
    [Errno.Isdir, ['EISDIR', 'not a regular file']],
    [Errno.Loop, ['ELOOP', 'too many symbolic links']],
    [Errno.Notcapable, ['ENOTCAPABLE', 'path leaves the mount']],
]);

function hostError(code: string, reason: string): Error & { code: string } {
    return Object.assign(new Error(`${code}: ${reason}`), { code });
}

export class Device extends Inode {
    constructor(
        id: bigint,
        readonly input?: Uint8Array,
        readonly output?: (bytes: Uint8Array) => void,
        readonly flush?: () => void,
    ) {
        super(id, Filetype.Character);
    }
}

export class Descriptor {
    entries?: [string, Inode][];
    offset = 0n;
    constructor(
        readonly node: Inode,
        public base: bigint,
        public inheriting = 0n,
        public flags = 0,
        readonly mount?: Uint8Array,
    ) {}
}

/** Guest descriptors have independent offsets and rights, including after reopening an inode. */
export class DescriptorTable {
    readonly fs = new MemoryFilesystem();
    private readonly mounts = new Map<string, MemoryDirectory>();
    private readonly descriptors = new Map<number, Descriptor>();
    private next = 0;

    constructor(options: WASIOptions) {
        const common = rights.stat | rights.setFlags | rights.poll;
        const input = new Device(
            this.fs.id(),
            options.stdin ? new Uint8Array(options.stdin) : new Uint8Array(),
        );
        this.add(new Descriptor(input, common | rights.read));
        for (const [write, print] of [
            [options.stdout, console.log],
            [options.stderr, console.error],
        ] as const) {
            const sink = write ? { write, flush: undefined } : consoleSink(print);
            this.add(
                new Descriptor(
                    new Device(this.fs.id(), undefined, sink.write, sink.flush),
                    common | rights.write,
                ),
            );
        }
        for (const [mount, dir] of Object.entries(options.preopens ?? {})) {
            if (mount.includes('\0')) {
                throw new TypeError('preopen name contains NUL');
            }
            const root = this.fs.directory(dir);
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
            if (!(node instanceof MemoryFile)) {
                fail(Errno.Isdir);
            }
            return node.contents();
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

    directory(fd: number, required: bigint): MemoryDirectory {
        const { node } = this.get(fd, required);
        if (!(node instanceof MemoryDirectory)) {
            fail(Errno.Notdir);
        }
        return node;
    }

    close(fd: number): void {
        const { node } = this.get(fd);
        if (node instanceof Device) {
            node.flush?.();
        }
        this.descriptors.delete(fd >>> 0);
        this.next = Math.min(this.next, fd >>> 0);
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
            if (node instanceof Device) {
                node.flush?.();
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
    if (node instanceof MemoryFile) {
        if (!write) {
            return node.read(bytes, offset);
        }
        node.write(bytes, offset);
        return bytes.length;
    }
    if (!(node instanceof Device)) {
        return fail(Errno.Isdir);
    }
    if (write && node.output) {
        const count = bytes.length;
        node.output(bytes);
        return count;
    }
    if (!write && node.input) {
        const chunk = node.input.subarray(Number(offset), Number(offset) + bytes.length);
        bytes.set(chunk);
        return chunk.length;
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
    if (write && position === undefined && descriptor.flags & 1) {
        offset = BigInt(descriptor.node.size);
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
        if (descriptor.node instanceof Device && write) {
            memory.refresh();
        }
        if (moved < length) {
            break;
        }
    }
    memory.view.setUint32(result, total, true);
    return Errno.Success;
}
