import { checkRights, encoder, Errno, fail, GuestMemory, rights } from './abi.js';
import { DescriptorTable, transferVectors } from './descriptors.js';
import { writeStat } from './paths.js';
import { timeChange, type FileHandle } from './vfs.js';

/** Directory cookies index a snapshot so a split dirent can be retried with the same cookie. */
function readDirectory(
    memory: GuestMemory,
    table: DescriptorTable,
    fd: number,
    buf: number,
    len: number,
    cookie: bigint,
    out: number,
): number {
    const directory = table.directory(fd, rights.readdir);
    const descriptor = table.get(fd);
    const dest = memory.slice(buf, len);
    out = memory.range(out, 4);
    if (cookie === 0n || !descriptor.entries) {
        descriptor.entries = directory.listing();
    }
    const entries = descriptor.entries;
    const header = new DataView(new ArrayBuffer(24));
    let used = 0;
    for (
        let index = Number(BigInt.asUintN(64, cookie));
        index < entries.length && used < dest.length;
        index++
    ) {
        const [name, ino, type] = entries[index];
        const bytes = encoder.encode(name);
        header.setBigUint64(0, BigInt(index + 1), true);
        header.setBigUint64(8, ino, true);
        header.setUint32(16, bytes.length, true);
        header.setUint8(20, type);
        for (const part of [new Uint8Array(header.buffer), bytes]) {
            const count = Math.min(part.length, dest.length - used);
            dest.set(part.subarray(0, count), used);
            used += count;
        }
    }
    memory.view.setUint32(out, used, true);
    return Errno.Success;
}

export function fdImports(memory: GuestMemory, table: DescriptorTable) {
    function mountName(fd: number): Uint8Array {
        return table.get(fd).mount ?? fail(Errno.Badf);
    }

    function file(fd: number, right: bigint): FileHandle {
        const { node } = table.get(fd, right);
        if (node.kind !== 'file') {
            fail(Errno.Badf);
        }
        return node;
    }

    return {
        fd_read: (fd: number, iovs: number, count: number, out: number) =>
            transferVectors(memory, table, false, fd, iovs, count, out),
        fd_write: (fd: number, iovs: number, count: number, out: number) =>
            transferVectors(memory, table, true, fd, iovs, count, out),
        fd_pread: (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
            transferVectors(memory, table, false, fd, iovs, count, out, offset),
        fd_pwrite: (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
            transferVectors(memory, table, true, fd, iovs, count, out, offset),
        fd_close(fd: number) {
            table.close(fd);
            return Errno.Success;
        },
        fd_renumber(from: number, to: number) {
            table.renumber(from, to);
            return Errno.Success;
        },
        fd_fdstat_get(fd: number, out: number) {
            const handle = table.get(fd);
            out = memory.range(out, 24);
            memory.view.setUint8(out, handle.node.type);
            memory.view.setUint16(out + 2, handle.flags, true);
            memory.view.setBigUint64(out + 8, handle.base, true);
            memory.view.setBigUint64(out + 16, handle.inheriting, true);
            return Errno.Success;
        },
        fd_fdstat_set_flags(fd: number, flags: number) {
            if (flags & ~31) {
                fail(Errno.Inval);
            }
            table.get(fd, rights.setFlags).flags = flags;
            return Errno.Success;
        },
        fd_fdstat_set_rights(fd: number, base: bigint, inheriting: bigint) {
            const handle = table.get(fd);
            checkRights(handle.base, base);
            checkRights(handle.inheriting, inheriting);
            handle.base = base;
            handle.inheriting = inheriting;
            return Errno.Success;
        },
        fd_filestat_get: (fd: number, out: number) =>
            writeStat(memory, out, table.get(fd, rights.stat).node.stat()),
        fd_filestat_set_times(fd: number, atime: bigint, mtime: bigint, flags: number) {
            table.get(fd, rights.times).node.setTimes(timeChange(atime, mtime, flags));
            return Errno.Success;
        },
        fd_filestat_set_size(fd: number, size: bigint) {
            file(fd, rights.size).resize(BigInt.asUintN(64, size));
            return Errno.Success;
        },
        fd_allocate(fd: number, offset: bigint, length: bigint) {
            const node = file(fd, rights.allocate);
            const end = BigInt.asUintN(64, offset) + BigInt.asUintN(64, length);
            if (end > node.size()) {
                node.resize(end);
            }
            return Errno.Success;
        },
        fd_seek(fd: number, delta: bigint, whence: number, out: number) {
            const handle = table.get(fd, whence === 1 && delta === 0n ? rights.tell : rights.seek);
            out = memory.range(out, 8);
            const { node } = handle;
            if (node.kind !== 'file') {
                fail(Errno.Spipe);
            }
            let offset = delta;
            switch (whence) {
                case 0:
                    break;
                case 1:
                    offset += handle.offset;
                    break;
                case 2:
                    offset += node.size();
                    break;
                default:
                    fail(Errno.Inval);
            }
            if (offset < 0n) {
                fail(Errno.Inval);
            }
            if (offset > 0xffff_ffff_ffff_ffffn) {
                fail(Errno.Overflow);
            }
            handle.offset = offset;
            memory.view.setBigUint64(out, offset, true);
            return Errno.Success;
        },
        fd_tell(fd: number, out: number) {
            const handle = table.get(fd, rights.tell);
            memory.view.setBigUint64(memory.range(out, 8), handle.offset, true);
            return Errno.Success;
        },
        fd_prestat_get(fd: number, out: number) {
            const name = mountName(fd);
            out = memory.range(out, 8);
            memory.view.setUint32(out, 0, true);
            memory.view.setUint32(out + 4, name.length, true);
            return Errno.Success;
        },
        fd_prestat_dir_name(fd: number, ptr: number, len: number) {
            const name = mountName(fd);
            if (len >>> 0 < name.length) {
                fail(Errno.Nametoolong);
            }
            memory.bytes.set(name, memory.range(ptr, name.length));
            return Errno.Success;
        },
        fd_readdir: (fd: number, buf: number, len: number, cookie: bigint, out: number) =>
            readDirectory(memory, table, fd, buf, len, cookie, out),
        fd_advise(fd: number, offset: bigint, len: bigint, advice: number) {
            const { node } = table.get(fd, rights.advise);
            if (advice < 0 || advice > 5) {
                fail(Errno.Inval);
            }
            if (node.kind === 'file') {
                node.advise(BigInt.asUintN(64, offset), BigInt.asUintN(64, len), advice);
            }
            return Errno.Success;
        },
        fd_sync(fd: number) {
            const { node } = table.get(fd, rights.sync);
            if (node.kind === 'file') {
                node.sync(false);
            } else if (node.kind === 'directory') {
                node.sync();
            }
            return Errno.Success;
        },
        fd_datasync(fd: number) {
            const { node } = table.get(fd, rights.datasync);
            if (node.kind === 'file') {
                node.sync(true);
            }
            return Errno.Success;
        },
    };
}
