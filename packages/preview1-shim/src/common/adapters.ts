import {
    type Directory,
    MemoryDirectory,
    MemoryFile,
    MemoryFilesystem,
    MemorySymlink,
} from './memory.js';
import type { DirectoryNode } from './vfs.js';

/**
 * Supplies preopened directories from application-chosen storage. `getRoot` runs once per
 * preopen when a `WASI` object is created. Guest calls then go to the returned directory
 * synchronously, so storage that is only reachable asynchronously must be loaded beforehand.
 * The adapter owns its roots: the application flushes and disposes it.
 */
export interface FilesystemAdapter<Capability = unknown> {
    getRoot(capability: Capability): DirectoryNode;
    dispose?(): void | Promise<void>;
}

/** Preopens backed by an adapter, keyed by guest mount name. */
export interface FilesystemConfig<Capability = unknown> {
    adapter: FilesystemAdapter<Capability>;
    preopens: Readonly<Record<string, Capability>>;
}

/**
 * Keeps directory trees in memory. Each tree is copied when first mounted. Mounting the same
 * tree object again, from this or another `WASI` object, shares the live copy, so guests can
 * see each other's changes. Unlike the `preopens` option, which copies every time.
 */
export class InMemoryFilesystemAdapter implements FilesystemAdapter<Directory> {
    readonly #filesystem: MemoryFilesystem;
    readonly #roots = new WeakMap<Directory, MemoryDirectory>();

    /** `onChange` runs after any change to file contents or directory entries. */
    constructor(options: { onChange?: () => void } = {}) {
        this.#filesystem = new MemoryFilesystem(options.onChange);
    }

    getRoot(tree: Directory): MemoryDirectory {
        let root = this.#roots.get(tree);
        if (!root) {
            root = this.#filesystem.directory(tree);
            this.#roots.set(tree, root);
        }
        return root;
    }
}

/** A directory's state as plain data. Symlinks are listed by path relative to the root. */
export interface Snapshot {
    tree: Directory;
    symlinks: Record<string, string>;
}

/** Copy a mounted in-memory directory out as plain data, for persistence. */
export function snapshot(root: MemoryDirectory): Snapshot {
    const symlinks: Record<string, string> = {};
    const walk = (dir: MemoryDirectory, prefix: string): Directory => {
        const tree: Directory = {};
        for (const [name, node] of dir.entries) {
            const path = prefix + name;
            if (node instanceof MemoryDirectory) {
                tree[name] = walk(node, path + '/');
            } else if (node instanceof MemoryFile) {
                tree[name] = node.contents();
            } else if (node instanceof MemorySymlink) {
                symlinks[path] = node.target;
            }
        }
        return tree;
    };
    return { tree: walk(root, ''), symlinks };
}

/** Place recorded symlinks back into a mounted tree. Paths whose parent is missing are skipped. */
export function restoreSymlinks(root: MemoryDirectory, symlinks: Record<string, string>): void {
    for (const [path, target] of Object.entries(symlinks)) {
        const parts = path.split('/').filter(Boolean);
        const name = parts.pop();
        let dir: MemoryDirectory | undefined = root;
        for (const part of parts) {
            const next: unknown = dir?.entries.get(part);
            dir = next instanceof MemoryDirectory ? next : undefined;
        }
        if (name && dir && !dir.entries.has(name) && !target.includes('\0')) {
            dir.createSymlink(name, target);
        }
    }
}
