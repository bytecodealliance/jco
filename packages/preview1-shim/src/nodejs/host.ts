import {
    type BigIntStats,
    closeSync,
    constants,
    fdatasyncSync,
    fstatSync,
    fsyncSync,
    ftruncateSync,
    futimesSync,
    linkSync,
    lstatSync,
    lutimesSync,
    mkdirSync,
    openSync,
    readdirSync,
    readlinkSync,
    readSync,
    realpathSync,
    renameSync,
    rmdirSync,
    statSync,
    symlinkSync,
    truncateSync,
    unlinkSync,
    utimesSync,
    writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve as absolute, sep } from 'node:path';
import { Errno, fail, Filetype } from '../common/abi.js';
import type { DeviceIO } from '../common/descriptors.js';
import type {
    DirectoryNode,
    FileHandle,
    FileNode,
    Node,
    Stat,
    SymlinkNode,
    TimeChange,
} from '../common/vfs.js';

const isWindows = process.platform === 'win32';

/** Every host mount shares one backend, so links and renames between host mounts reach the OS. */
const backend = { name: 'host' };

const errnos: Record<string, Errno> = {
    E2BIG: Errno.Toobig,
    EACCES: Errno.Acces,
    EAGAIN: Errno.Again,
    EALREADY: Errno.Already,
    EBADF: Errno.Badf,
    EBUSY: Errno.Busy,
    EDEADLK: Errno.Deadlk,
    EDQUOT: Errno.Dquot,
    EEXIST: Errno.Exist,
    EFBIG: Errno.Fbig,
    EILSEQ: Errno.Ilseq,
    EINPROGRESS: Errno.Inprogress,
    EINTR: Errno.Intr,
    EINVAL: Errno.Inval,
    EIO: Errno.Io,
    EISDIR: Errno.Isdir,
    ELOOP: Errno.Loop,
    EMLINK: Errno.Mlink,
    EMSGSIZE: Errno.Msgsize,
    ENAMETOOLONG: Errno.Nametoolong,
    ENODEV: Errno.Nodev,
    ENOENT: Errno.Noent,
    ENOLCK: Errno.Nolck,
    ENOMEM: Errno.Nomem,
    ENOSPC: Errno.Nospc,
    ENOSYS: Errno.Nosys,
    ENOTDIR: Errno.Notdir,
    ENOTEMPTY: Errno.Notempty,
    ENOTRECOVERABLE: Errno.Notrecoverable,
    ENOTSUP: Errno.Notsup,
    ENOTTY: Errno.Notty,
    ENXIO: Errno.Nxio,
    EOPNOTSUPP: Errno.Notsup,
    EOVERFLOW: Errno.Overflow,
    EPERM: Errno.Perm,
    EPIPE: Errno.Pipe,
    EROFS: Errno.Rofs,
    ESPIPE: Errno.Spipe,
    ETXTBSY: Errno.Txtbsy,
    EWOULDBLOCK: Errno.Again,
    EXDEV: Errno.Xdev,
};

/** Report host filesystem failures as guest errno values. Other exceptions propagate. */
export function host<T>(operation: () => T): T {
    try {
        return operation();
    } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) {
            fail(errnos[code] ?? Errno.Io);
        }
        throw error;
    }
}

type NativeHelpers = typeof import('@bytecodealliance/jco-node-fs');
let native: NativeHelpers | null | undefined;

/** The native helpers load on first use. Without a prebuilt binary, renames use Node's own. */
function helpers(): NativeHelpers | null {
    if (native === undefined) {
        try {
            native = createRequire(import.meta.url)('@bytecodealliance/jco-node-fs');
        } catch {
            native = null;
        }
    }
    return native ?? null;
}

const advice = ['normal', 'sequential', 'random', 'will-need', 'dont-need', 'no-reuse'] as const;

function filetype(stats: BigIntStats): Filetype {
    if (stats.isFile()) {
        return Filetype.Regular;
    }
    if (stats.isDirectory()) {
        return Filetype.Directory;
    }
    if (stats.isSymbolicLink()) {
        return Filetype.Symlink;
    }
    if (stats.isCharacterDevice()) {
        return Filetype.Character;
    }
    if (stats.isBlockDevice()) {
        return Filetype.Block;
    }
    if (stats.isSocket()) {
        return Filetype.SocketStream;
    }
    return Filetype.Unknown;
}

function toStat(stats: BigIntStats): Stat {
    return {
        dev: stats.dev,
        ino: stats.ino,
        type: filetype(stats),
        nlink: stats.nlink,
        size: stats.size,
        atime: stats.atimeNs,
        mtime: stats.mtimeNs,
        ctime: stats.ctimeNs,
    };
}

/** Node takes times in seconds. Microseconds keep the conversion exact within a double. */
function seconds(ns: bigint): number {
    return Number(ns / 1000n) / 1_000_000;
}

function times(current: BigIntStats, { atime, mtime }: TimeChange): [number, number] {
    return [seconds(atime ?? current.atimeNs), seconds(mtime ?? current.mtimeNs)];
}

abstract class HostNode implements Node {
    readonly backend = backend;
    abstract readonly type: Filetype;

    constructor(
        readonly path: string,
        private found?: BigIntStats,
    ) {}

    protected lstat(): BigIntStats {
        return host(() => lstatSync(this.path, { bigint: true }));
    }

    /** The lookup that found this entry already read its metadata. Use it once, then refresh. */
    protected fresh(): BigIntStats | undefined {
        const found = this.found;
        this.found = undefined;
        return found;
    }

    stat(): Stat {
        return toStat(this.fresh() ?? this.lstat());
    }

    setTimes(change: TimeChange): void {
        if (change.atime !== undefined || change.mtime !== undefined) {
            const [atime, mtime] = times(this.lstat(), change);
            host(() => utimesSync(this.path, atime, mtime));
        }
    }

    same(other: Node): boolean {
        if (!(other instanceof HostNode)) {
            return false;
        }
        const mine = this.lstat();
        const theirs = other.lstat();
        return mine.dev === theirs.dev && mine.ino === theirs.ino;
    }
}

class HostSymlink extends HostNode implements SymlinkNode {
    readonly type = Filetype.Symlink;

    readlink(): string {
        const target = host(() => readlinkSync(this.path));
        return isWindows ? target.replaceAll('\\', '/') : target;
    }

    override setTimes(change: TimeChange): void {
        if (change.atime !== undefined || change.mtime !== undefined) {
            const [atime, mtime] = times(this.lstat(), change);
            host(() => lutimesSync(this.path, atime, mtime));
        }
    }
}

class HostFile extends HostNode implements FileNode {
    constructor(
        path: string,
        readonly type: Filetype,
        found?: BigIntStats,
    ) {
        super(path, found);
    }

    open(read: boolean, write: boolean, truncate: boolean): FileHandle {
        // Opening a FIFO or socket could block the thread that runs the guest.
        if (this.type === Filetype.Unknown || this.type === Filetype.SocketStream) {
            fail(Errno.Notsup);
        }
        if (truncate && !write) {
            host(() => truncateSync(this.path, 0));
        }
        const access = write ? (read ? constants.O_RDWR : constants.O_WRONLY) : constants.O_RDONLY;
        const flags =
            access | (truncate && write ? constants.O_TRUNC : 0) | (constants.O_NOFOLLOW ?? 0);
        return new HostFileHandle(
            host(() => openSync(this.path, flags)),
            this.type,
        );
    }
}

class HostFileHandle implements FileHandle {
    readonly kind = 'file';
    private fd: number;

    constructor(
        fd: number,
        readonly type: Filetype,
    ) {
        this.fd = fd;
    }

    /**
     * Devices such as terminals cannot seek, so they ignore the descriptor offset. Node treats a
     * position that is not a number as the current file position, so offsets must be numbers.
     */
    private position(offset: bigint): number | null {
        if (this.type === Filetype.Character) {
            return null;
        }
        if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
            fail(Errno.Fbig);
        }
        return Number(offset);
    }

    read(into: Uint8Array, offset: bigint): number {
        return host(() => readSync(this.fd, into, 0, into.length, this.position(offset)));
    }

    write(from: Uint8Array, offset: bigint): number {
        return host(() => writeSync(this.fd, from, 0, from.length, this.position(offset)));
    }

    private fstat(): BigIntStats {
        return host(() => fstatSync(this.fd, { bigint: true }));
    }

    size(): bigint {
        return this.fstat().size;
    }

    resize(size: bigint): void {
        if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
            fail(Errno.Fbig);
        }
        host(() => ftruncateSync(this.fd, Number(size)));
    }

    stat(): Stat {
        return toStat(this.fstat());
    }

    setTimes(change: TimeChange): void {
        if (change.atime !== undefined || change.mtime !== undefined) {
            const [atime, mtime] = times(this.fstat(), change);
            host(() => futimesSync(this.fd, atime, mtime));
        }
    }

    sync(dataOnly: boolean): void {
        host(() => (dataOnly ? fdatasyncSync : fsyncSync)(this.fd));
    }

    advise(offset: bigint, length: bigint, hint: number): void {
        const fadvise = helpers()?.fadvise;
        if (fadvise) {
            host(() => fadvise(this.fd, offset, length, advice[hint]));
        }
    }

    close(): void {
        if (this.fd >= 0) {
            const fd = this.fd;
            this.fd = -1;
            host(() => closeSync(fd));
        }
    }
}

function hostNode(path: string, stats: BigIntStats): Node {
    if (stats.isDirectory()) {
        return new HostDirectory(path, undefined, false, stats);
    }
    if (stats.isSymbolicLink()) {
        return new HostSymlink(path, stats);
    }
    return new HostFile(path, filetype(stats), stats);
}

type Identity = readonly [dev: bigint, ino: bigint];

function identity(path: string): Identity {
    const stats = host(() => statSync(path, { bigint: true }));
    return [stats.dev, stats.ino];
}

/**
 * A host directory, addressed by path because Node has no openat(). Descriptors and mounts pin
 * the directory's real path and check it before each lookup, so a symlink placed into that path
 * afterwards is refused instead of followed.
 */
export class HostDirectory extends HostNode implements DirectoryNode {
    readonly kind = 'directory';
    readonly type = Filetype.Directory;

    constructor(
        path: string,
        private readonly pinned?: Identity,
        private readonly root = false,
        found?: BigIntStats,
    ) {
        super(path, found);
    }

    /** Mount a host directory as a preopen. */
    static mount(path: string): HostDirectory {
        const real = realpathSync(absolute(path));
        if (!statSync(real).isDirectory()) {
            throw new TypeError(`preopen ${JSON.stringify(path)} is not a directory`);
        }
        return new HostDirectory(real, identity(real), true);
    }

    private child(name: string): string {
        // Windows reads these as separators, drive letters or alternate data streams.
        if (isWindows && /[\\:]/.test(name)) {
            fail(Errno.Inval);
        }
        return join(this.path, name);
    }

    override stat(): Stat {
        return toStat(this.fresh() ?? host(() => statSync(this.path, { bigint: true })));
    }

    lookup(name: string): Node | undefined {
        const path = this.child(name);
        const stats = host(() => lstatSync(path, { bigint: true, throwIfNoEntry: false }));
        return stats && hostNode(path, stats);
    }

    /** One stat confirms the path still names the directory it named when pinned. */
    verify(): void {
        if (this.pinned) {
            const [dev, ino] = identity(this.path);
            if (dev !== this.pinned[0] || ino !== this.pinned[1]) {
                fail(Errno.Notcapable);
            }
        }
    }

    openDirectory(): DirectoryNode {
        const real = host(() => realpathSync(this.path));
        return new HostDirectory(real, identity(real));
    }

    listing(): [string, bigint, Filetype][] {
        const self = this.stat();
        const parent = this.root
            ? self
            : toStat(host(() => statSync(dirname(this.path), { bigint: true })));
        const entries: [string, bigint, Filetype][] = [
            ['.', self.ino, Filetype.Directory],
            ['..', parent.ino, Filetype.Directory],
        ];
        for (const name of host(() => readdirSync(this.path))) {
            const stats = host(() =>
                lstatSync(join(this.path, name), { bigint: true, throwIfNoEntry: false }),
            );
            if (stats) {
                entries.push([name, stats.ino, filetype(stats)]);
            }
        }
        return entries;
    }

    isEmpty(): boolean {
        return host(() => readdirSync(this.path)).length === 0;
    }

    /** The host reports operations inside a removed directory itself. */
    exists(): boolean {
        return true;
    }

    contains(other: DirectoryNode): boolean {
        return (
            other instanceof HostDirectory &&
            (other.path === this.path || other.path.startsWith(this.path + sep))
        );
    }

    createFile(name: string): FileNode {
        const path = this.child(name);
        host(() =>
            closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY)),
        );
        return new HostFile(path, Filetype.Regular);
    }

    createDirectory(name: string): void {
        const path = this.child(name);
        host(() => mkdirSync(path));
    }

    createSymlink(name: string, target: string): void {
        const path = this.child(name);
        if (!isWindows) {
            host(() => symlinkSync(target, path));
            return;
        }
        // Windows records whether a symlink names a directory when it is created.
        const native = target.replaceAll('/', '\\');
        let kind: 'dir' | 'file' = 'file';
        try {
            kind = statSync(join(this.path, native)).isDirectory() ? 'dir' : 'file';
        } catch {
            // A dangling symlink is created as a file link.
        }
        host(() => symlinkSync(native, path, kind));
    }

    link(name: string, node: Node): void {
        const path = this.child(name);
        host(() => linkSync((node as HostNode).path, path));
    }

    remove(name: string, node: Node): void {
        const path = this.child(name);
        if (node.type === Filetype.Directory) {
            host(() => rmdirSync(path));
            return;
        }
        try {
            host(() => unlinkSync(path));
        } catch (error) {
            // Windows removes a directory symlink with rmdir.
            if (!isWindows || node.type !== Filetype.Symlink) {
                throw error;
            }
            host(() => rmdirSync(path));
        }
    }

    rename(name: string, _node: Node, to: DirectoryNode, toName: string): void {
        const from = this.child(name);
        const target = (to as HostDirectory).child(toName);
        // Node cannot replace an empty directory on Windows. The native helper can.
        const rename = helpers()?.rename ?? renameSync;
        host(() => rename(from, target));
    }

    sync(): void {
        // Windows cannot open a directory as a file, and has nothing to flush for one.
        if (isWindows) {
            return;
        }
        const fd = host(() => openSync(this.path, constants.O_RDONLY));
        try {
            host(() => fsyncSync(fd));
        } finally {
            closeSync(fd);
        }
    }

    close(): void {}
}

let pause: Int32Array | undefined;

/** Wait briefly for a non-blocking standard stream. Node's main thread may block in Atomics.wait. */
function waitForStream(): void {
    pause ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(pause, 0, 0, 1);
}

/** Read the host process's standard input synchronously. */
export function processInput(fd: number): DeviceIO {
    return {
        read(into) {
            for (;;) {
                try {
                    return readSync(fd, into, 0, into.length, null);
                } catch (error) {
                    const code = (error as { code?: string }).code;
                    if (code === 'EAGAIN') {
                        waitForStream();
                        continue;
                    }
                    if (code === 'EOF') {
                        return 0;
                    }
                    return host(() => {
                        throw error;
                    });
                }
            }
        },
    };
}

/** Write to the host process's standard output or error synchronously and completely. */
export function processOutput(fd: number): DeviceIO {
    return {
        write(bytes) {
            for (let written = 0; written < bytes.length; ) {
                try {
                    written += writeSync(fd, bytes, written, bytes.length - written);
                } catch (error) {
                    if ((error as { code?: string }).code === 'EAGAIN') {
                        waitForStream();
                        continue;
                    }
                    host(() => {
                        throw error;
                    });
                }
            }
        },
    };
}
