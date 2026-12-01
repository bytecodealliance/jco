import {
    checkRights,
    directoryRights,
    encoder,
    Errno,
    fail,
    fileRights,
    GuestMemory,
    rights,
} from './abi.js';
import { Descriptor, DescriptorTable } from './descriptors.js';
import {
    containsDirectory,
    entryAt,
    type EntryOptions,
    Inode,
    MemoryDirectory,
    MemoryFile,
    resolve,
    Symlink,
} from './filesystem.js';

export function writeStat(memory: GuestMemory, out: number, node: Inode): number {
    out = memory.range(out, 64);
    const view = memory.view;
    view.setBigUint64(out, 1n, true); // One in-memory filesystem per instance.
    view.setBigUint64(out + 8, node.id, true);
    view.setUint8(out + 16, node.type);
    view.setBigUint64(out + 24, node.links, true);
    view.setBigUint64(out + 32, BigInt(node.size), true);
    view.setBigUint64(out + 40, node.atime, true);
    view.setBigUint64(out + 48, node.mtime, true);
    view.setBigUint64(out + 56, node.ctime, true);
    return Errno.Success;
}

function followLink(flags: number): boolean {
    if (flags & ~1) {
        fail(Errno.Inval);
    }
    return Boolean(flags & 1);
}

/** Translate Preview 1 directory operations and enforce both descriptors' capabilities. */
export function pathImports(memory: GuestMemory, table: DescriptorTable) {
    function entry(fd: number, right: bigint, path: string, options?: EntryOptions) {
        return entryAt(table.directory(fd, right), path, options);
    }

    function lookup(fd: number, right: bigint, flags: number, ptr: number, len: number) {
        return resolve(table.directory(fd, right), memory.path(ptr, len), followLink(flags)).node!;
    }

    return {
        path_open(
            fd: number,
            lookupFlags: number,
            ptr: number,
            len: number,
            openFlags: number,
            base: bigint,
            inheriting: bigint,
            flags: number,
            out: number,
        ) {
            out = memory.range(out, 4);
            const follow = followLink(lookupFlags);
            if (openFlags & ~15 || flags & ~31) {
                fail(Errno.Inval);
            }
            const create = Boolean(openFlags & 1);
            const directory = Boolean(openFlags & 2);
            const exclusive = Boolean(openFlags & 4) && create;
            const truncate = Boolean(openFlags & 8);
            if (create && directory) {
                fail(Errno.Inval);
            }
            const parent = table.get(
                fd,
                rights.open | (create ? rights.create : 0n) | (truncate ? rights.pathSize : 0n),
            );
            checkRights(
                parent.inheriting,
                base |
                    inheriting |
                    (flags & 2 ? rights.datasync : 0n) |
                    (flags & 24 ? rights.sync : 0n),
            );
            if (!(parent.node instanceof MemoryDirectory)) {
                fail(Errno.Notdir);
            }
            const path = memory.path(ptr, len);
            const trimmed = create ? path.replace(/\/+$/, '') : path;
            const location = resolve(parent.node, trimmed, follow && !exclusive, create);
            // Creation through a trailing slash fails once the parent resolves, as on Linux.
            if (trimmed.length !== path.length) {
                fail(Errno.Isdir);
            }
            let node = location.node;
            if (node && exclusive) {
                fail(Errno.Exist);
            }
            if (node instanceof Symlink) {
                fail(Errno.Loop);
            }
            if (directory && !(node instanceof MemoryDirectory)) {
                fail(Errno.Notdir);
            }
            if (node instanceof MemoryDirectory && base & rights.write) {
                fail(Errno.Isdir);
            }
            if (!node) {
                if (!location.parent.links) {
                    fail(Errno.Noent);
                }
                node = new MemoryFile(table.fs.id());
                location.parent.entries.set(location.name, node);
                location.parent.touch();
            }
            if (truncate) {
                if (!(node instanceof MemoryFile)) {
                    fail(Errno.Isdir);
                }
                node.resize(0n);
            }
            const isDirectory = node instanceof MemoryDirectory;
            const handle = new Descriptor(
                node,
                base & (isDirectory ? directoryRights : fileRights),
                isDirectory ? inheriting : 0n,
                flags,
            );
            memory.view.setUint32(out, table.add(handle), true);
            return Errno.Success;
        },
        path_filestat_get(fd: number, flags: number, ptr: number, len: number, out: number) {
            return writeStat(memory, out, lookup(fd, rights.pathStat, flags, ptr, len));
        },
        path_filestat_set_times(
            fd: number,
            flags: number,
            ptr: number,
            len: number,
            atime: bigint,
            mtime: bigint,
            times: number,
        ) {
            lookup(fd, rights.pathTimes, flags, ptr, len).setTimes(atime, mtime, times);
            return Errno.Success;
        },
        path_create_directory(fd: number, ptr: number, len: number) {
            const location = entry(fd, rights.mkdir, memory.path(ptr, len), {
                directorySlash: true,
                dot: Errno.Exist,
            });
            if (location.node) {
                fail(Errno.Exist);
            }
            location.parent.entries.set(
                location.name,
                new MemoryDirectory(table.fs.id(), location.parent),
            );
            location.parent.touch();
            return Errno.Success;
        },
        path_remove_directory(fd: number, ptr: number, len: number) {
            const { parent, name, node } = entry(fd, rights.rmdir, memory.path(ptr, len), {
                dot: Errno.Inval,
                dotdot: Errno.Notempty,
            });
            if (!node) {
                fail(Errno.Noent);
            }
            if (!(node instanceof MemoryDirectory)) {
                fail(Errno.Notdir);
            }
            if (node.entries.size) {
                fail(Errno.Notempty);
            }
            parent.entries.delete(name);
            node.links--;
            parent.touch();
            return Errno.Success;
        },
        path_unlink_file(fd: number, ptr: number, len: number) {
            const { parent, name, node } = entry(fd, rights.unlink, memory.path(ptr, len), {
                dot: Errno.Isdir,
            });
            if (!node) {
                fail(Errno.Noent);
            }
            if (node instanceof MemoryDirectory) {
                fail(Errno.Isdir);
            }
            parent.entries.delete(name);
            node.links--;
            parent.touch();
            return Errno.Success;
        },
        path_symlink(target: number, targetLen: number, fd: number, ptr: number, len: number) {
            const path = memory.path(target, targetLen);
            // Preview 2 and 3 specify not-permitted for symlinks to absolute paths.
            if (path.startsWith('/')) {
                fail(Errno.Perm);
            }
            const { parent, name, node } = entry(fd, rights.symlink, memory.path(ptr, len), {
                dot: Errno.Exist,
            });
            if (node) {
                fail(Errno.Exist);
            }
            parent.entries.set(name, new Symlink(table.fs.id(), path));
            parent.touch();
            return Errno.Success;
        },
        path_readlink(
            fd: number,
            ptr: number,
            len: number,
            buf: number,
            bufLen: number,
            out: number,
        ) {
            const node = lookup(fd, rights.readlink, 0, ptr, len);
            if (!(node instanceof Symlink)) {
                fail(Errno.Inval);
            }
            out = memory.range(out, 4);
            const dest = memory.slice(buf, bufLen);
            const bytes = encoder.encode(node.target).subarray(0, dest.length);
            dest.set(bytes);
            memory.view.setUint32(out, bytes.length, true);
            return Errno.Success;
        },
        path_link(
            fd: number,
            flags: number,
            src: number,
            srcLen: number,
            to: number,
            dst: number,
            dstLen: number,
        ) {
            const node = lookup(fd, rights.linkSource, flags, src, srcLen);
            if (node instanceof MemoryDirectory) {
                fail(Errno.Perm);
            }
            const target = entry(to, rights.linkTarget, memory.path(dst, dstLen), {
                dot: Errno.Exist,
            });
            if (target.node) {
                fail(Errno.Exist);
            }
            target.parent.entries.set(target.name, node);
            node.links++;
            target.parent.touch();
            return Errno.Success;
        },
        path_rename(
            fd: number,
            src: number,
            srcLen: number,
            to: number,
            dst: number,
            dstLen: number,
        ) {
            const source = entry(fd, rights.renameSource, memory.path(src, srcLen));
            const node = source.node;
            if (!node) {
                fail(Errno.Noent);
            }
            const destination = memory.path(dst, dstLen);
            const target = entry(to, rights.renameTarget, destination, { directorySlash: true });
            // Only a directory can be renamed to a path with a trailing slash.
            if (!(node instanceof MemoryDirectory) && destination.endsWith('/')) {
                fail(Errno.Notdir);
            }
            if (target.node === node) {
                return Errno.Success;
            }
            if (node instanceof MemoryDirectory) {
                if (containsDirectory(node, target.parent)) {
                    fail(Errno.Inval);
                }
                if (target.node && !(target.node instanceof MemoryDirectory)) {
                    fail(Errno.Notdir);
                }
            } else if (target.node instanceof MemoryDirectory) {
                fail(Errno.Isdir);
            }
            if (target.node instanceof MemoryDirectory && target.node.entries.size) {
                fail(Errno.Notempty);
            }
            if (target.node) {
                target.node.links--;
            }
            if (node instanceof MemoryDirectory) {
                node.parent = target.parent;
            }
            source.parent.entries.delete(source.name);
            target.parent.entries.set(target.name, node);
            source.parent.touch();
            target.parent.touch();
            return Errno.Success;
        },
    };
}
