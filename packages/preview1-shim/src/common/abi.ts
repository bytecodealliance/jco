/** Numeric values and record layouts follow the wasm32 wasi_snapshot_preview1 ABI. */
export const enum Errno {
    Success = 0,
    Toobig = 1,
    Acces = 2,
    Again = 6,
    Already = 7,
    Badf = 8,
    Busy = 10,
    Deadlk = 16,
    Dquot = 19,
    Exist = 20,
    Fault = 21,
    Fbig = 22,
    Ilseq = 25,
    Inprogress = 26,
    Intr = 27,
    Inval = 28,
    Io = 29,
    Isdir = 31,
    Loop = 32,
    Mlink = 34,
    Msgsize = 35,
    Nametoolong = 37,
    Nodev = 43,
    Noent = 44,
    Nolck = 46,
    Nomem = 48,
    Nospc = 51,
    Nosys = 52,
    Notdir = 54,
    Notempty = 55,
    Notrecoverable = 56,
    Notsock = 57,
    Notsup = 58,
    Notty = 59,
    Nxio = 60,
    Overflow = 61,
    Perm = 63,
    Pipe = 64,
    Rofs = 69,
    Spipe = 70,
    Txtbsy = 74,
    Xdev = 75,
    Notcapable = 76,
}

export const enum Filetype {
    Unknown = 0,
    Block = 1,
    Character = 2,
    Directory = 3,
    Regular = 4,
    SocketDgram = 5,
    SocketStream = 6,
    Symlink = 7,
}

export const rights = {
    datasync: 1n,
    read: 1n << 1n,
    seek: 1n << 2n,
    setFlags: 1n << 3n,
    sync: 1n << 4n,
    tell: 1n << 5n,
    write: 1n << 6n,
    advise: 1n << 7n,
    allocate: 1n << 8n,
    mkdir: 1n << 9n,
    create: 1n << 10n,
    linkSource: 1n << 11n,
    linkTarget: 1n << 12n,
    open: 1n << 13n,
    readdir: 1n << 14n,
    readlink: 1n << 15n,
    renameSource: 1n << 16n,
    renameTarget: 1n << 17n,
    pathStat: 1n << 18n,
    pathSize: 1n << 19n,
    pathTimes: 1n << 20n,
    stat: 1n << 21n,
    size: 1n << 22n,
    times: 1n << 23n,
    symlink: 1n << 24n,
    rmdir: 1n << 25n,
    unlink: 1n << 26n,
    poll: 1n << 27n,
};

export const fileRights =
    rights.datasync |
    rights.read |
    rights.seek |
    rights.setFlags |
    rights.sync |
    rights.tell |
    rights.write |
    rights.advise |
    rights.allocate |
    rights.stat |
    rights.size |
    rights.times |
    rights.poll;
export const directoryRights =
    rights.mkdir |
    rights.create |
    rights.linkSource |
    rights.linkTarget |
    rights.open |
    rights.readdir |
    rights.readlink |
    rights.renameSource |
    rights.renameTarget |
    rights.pathStat |
    rights.pathSize |
    rights.pathTimes |
    rights.stat |
    rights.times |
    rights.symlink |
    rights.rmdir |
    rights.unlink |
    rights.sync |
    rights.advise |
    rights.setFlags |
    rights.poll;

/** Only failures raised by the ABI layer are translated into guest errno values. */
export class WasiError extends Error {
    constructor(readonly errno: Errno) {
        super(`WASI errno ${errno}`);
    }
}

export function fail(errno: Errno): never {
    throw new WasiError(errno);
}

export function checkRights(available: bigint, requested: bigint): void {
    if ((requested & available) === requested) {
        return;
    }
    // Preview 1 grants tell implicitly to a descriptor with seek.
    if (available & rights.seek) {
        available |= rights.tell;
    }
    if ((requested & available) !== requested) {
        fail(Errno.Notcapable);
    }
}

export const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Browsers reject shared views in TextDecoder, so decode those from a private copy. */
export function decodable(bytes: Uint8Array): Uint8Array {
    return bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice();
}

/** Refresh both views after memory.grow, including growth inside a host callback. */
export class GuestMemory {
    private memory?: WebAssembly.Memory;
    private buffer?: ArrayBuffer;
    view!: DataView;
    /** Backed by a SharedArrayBuffer when the guest exports shared memory. */
    bytes!: Uint8Array;

    bind(memory: WebAssembly.Memory): void {
        if (this.memory) {
            throw new Error('WASI instance already initialized');
        }
        this.memory = memory;
    }

    refresh(): void {
        if (!this.memory) {
            throw new Error('call start() or initialize() before using WASI imports');
        }
        const buffer = this.memory.buffer;
        if (this.buffer !== buffer || this.bytes.byteLength !== buffer.byteLength) {
            this.buffer = buffer;
            this.bytes = new Uint8Array(buffer);
            this.view = new DataView(buffer);
        }
    }

    /** Validate the complete range before the caller modifies host or guest state. */
    range(pointer: number, length: number): number {
        const start = pointer >>> 0;
        if (start + length > this.bytes.length) {
            fail(Errno.Fault);
        }
        return start;
    }

    slice(pointer: number, length: number): Uint8Array {
        const start = this.range(pointer, length >>> 0);
        return this.bytes.subarray(start, start + (length >>> 0));
    }

    path(pointer: number, length: number): string {
        const bytes = this.slice(pointer, length);
        if (!bytes.length) {
            fail(Errno.Noent);
        }
        if (bytes.includes(0)) {
            fail(Errno.Inval);
        }
        try {
            return decoder.decode(decodable(bytes));
        } catch {
            return fail(Errno.Ilseq);
        }
    }
}

/** Pre-encode immutable argv/environ once. Only the absolute pointers depend on the guest. */
export class StringVector {
    private readonly offsets: number[];
    private readonly data: Uint8Array;

    constructor(values: readonly string[]) {
        if (values.some((value) => value.includes('\0'))) {
            throw new TypeError('WASI strings cannot contain NUL');
        }
        this.data = encoder.encode(values.length ? values.join('\0') + '\0' : '');
        this.offsets = [];
        for (let offset = 0; offset < this.data.length; ) {
            this.offsets.push(offset);
            offset = this.data.indexOf(0, offset) + 1;
        }
    }

    sizes(memory: GuestMemory, count: number, size: number): number {
        count = memory.range(count, 4);
        size = memory.range(size, 4);
        memory.view.setUint32(count, this.offsets.length, true);
        memory.view.setUint32(size, this.data.length, true);
        return Errno.Success;
    }

    write(memory: GuestMemory, table: number, data: number): number {
        table = memory.range(table, this.offsets.length * 4);
        data = memory.range(data, this.data.length);
        memory.bytes.set(this.data, data);
        for (const offset of this.offsets) {
            memory.view.setUint32(table, data + offset, true);
            table += 4;
        }
        return Errno.Success;
    }
}
