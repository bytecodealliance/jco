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
import { Descriptor, DescriptorTable, type Opened } from './descriptors.js';
import {
    entryAt,
    type EntryOptions,
    type FileNode,
    isDirectory,
    isSymlink,
    resolve,
    type Stat,
    timeChange,
} from './vfs.js';

export function writeStat(memory: GuestMemory, out: number, stat: Stat): number {
    out = memory.range(out, 64);
    const view = memory.view;
    view.setBigUint64(out, stat.dev, true);
    view.setBigUint64(out + 8, stat.ino, true);
    view.setUint8(out + 16, stat.type);
    view.setBigUint64(out + 24, stat.nlink, true);
    view.setBigUint64(out + 32, stat.size, true);
    view.setBigUint64(out + 40, stat.atime, true);
    view.setBigUint64(out + 48, stat.mtime, true);
    view.setBigUint64(out + 56, stat.ctime, true);
    return Errno.Success;
}

function followLink(flags: number): boolean {
    if (flags & ~1) {
        fail(Errno.Inval);
    }
    return Boolean(flags & 1);
}

/**
 * Translate Preview 1 directory operations and enforce both descriptors' capabilities. Every
 * check happens here, against single entries found by the shared resolver, so each backend
 * reports the same errors.
 */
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
            const descriptor = table.get(
                fd,
                rights.open | (create ? rights.create : 0n) | (truncate ? rights.pathSize : 0n),
            );
            checkRights(
                descriptor.inheriting,
                base |
                    inheriting |
                    (flags & 2 ? rights.datasync : 0n) |
                    (flags & 24 ? rights.sync : 0n),
            );
            const parent = descriptor.node;
            if (parent.kind !== 'directory') {
                fail(Errno.Notdir);
            }
            const path = memory.path(ptr, len);
            const trimmed = create ? path.replace(/\/+$/, '') : path;
            const location = resolve(parent, trimmed, follow && !exclusive, create);
            // Creation through a trailing slash fails once the parent resolves, as on Linux.
            if (trimmed.length !== path.length) {
                fail(Errno.Isdir);
            }
            let node = location.node;
            if (node && exclusive) {
                fail(Errno.Exist);
            }
            if (isSymlink(node)) {
                fail(Errno.Loop);
            }
            if (directory && !isDirectory(node)) {
                fail(Errno.Notdir);
            }
            if (isDirectory(node) && base & rights.write) {
                fail(Errno.Isdir);
            }
            if (truncate && isDirectory(node)) {
                fail(Errno.Isdir);
            }
            if (!node) {
                if (!location.parent.exists()) {
                    fail(Errno.Noent);
                }
                node = location.parent.createFile(location.name);
            }
            let opened: Opened;
            if (isDirectory(node)) {
                opened = node.openDirectory();
            } else {
                opened = (node as FileNode).open(
                    Boolean(base & rights.read),
                    Boolean(base & rights.write),
                    truncate,
                );
            }
            const handle = new Descriptor(
                opened,
                base & (opened.kind === 'directory' ? directoryRights : fileRights),
                opened.kind === 'directory' ? inheriting : 0n,
                flags,
            );
            try {
                memory.view.setUint32(out, table.add(handle), true);
            } catch (error) {
                opened.close();
                throw error;
            }
            return Errno.Success;
        },
        path_filestat_get(fd: number, flags: number, ptr: number, len: number, out: number) {
            return writeStat(memory, out, lookup(fd, rights.pathStat, flags, ptr, len).stat());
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
            const node = lookup(fd, rights.pathTimes, flags, ptr, len);
            node.setTimes(timeChange(atime, mtime, times));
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
            location.parent.createDirectory(location.name);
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
            if (!isDirectory(node)) {
                fail(Errno.Notdir);
            }
            if (!node.isEmpty()) {
                fail(Errno.Notempty);
            }
            parent.remove(name, node);
            return Errno.Success;
        },
        path_unlink_file(fd: number, ptr: number, len: number) {
            const { parent, name, node } = entry(fd, rights.unlink, memory.path(ptr, len), {
                dot: Errno.Isdir,
            });
            if (!node) {
                fail(Errno.Noent);
            }
            if (isDirectory(node)) {
                fail(Errno.Isdir);
            }
            parent.remove(name, node);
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
            parent.createSymlink(name, path);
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
            if (!isSymlink(node)) {
                fail(Errno.Inval);
            }
            out = memory.range(out, 4);
            const dest = memory.slice(buf, bufLen);
            const bytes = encoder.encode(node.readlink()).subarray(0, dest.length);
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
            if (isDirectory(node)) {
                fail(Errno.Perm);
            }
            const target = entry(to, rights.linkTarget, memory.path(dst, dstLen), {
                dot: Errno.Exist,
            });
            if (target.node) {
                fail(Errno.Exist);
            }
            if (node.backend !== target.parent.backend) {
                fail(Errno.Xdev);
            }
            target.parent.link(target.name, node);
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
            if (!isDirectory(node) && destination.endsWith('/')) {
                fail(Errno.Notdir);
            }
            if (target.node?.same(node)) {
                return Errno.Success;
            }
            if (node.backend !== target.parent.backend) {
                fail(Errno.Xdev);
            }
            if (isDirectory(node)) {
                if (node.contains(target.parent)) {
                    fail(Errno.Inval);
                }
                if (target.node && !isDirectory(target.node)) {
                    fail(Errno.Notdir);
                }
            } else if (isDirectory(target.node)) {
                fail(Errno.Isdir);
            }
            if (isDirectory(target.node) && !target.node.isEmpty()) {
                fail(Errno.Notempty);
            }
            source.parent.rename(source.name, node, target.parent, target.name, target.node);
            return Errno.Success;
        },
    };
}
