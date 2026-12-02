import {
    type FilesystemAdapter,
    restoreSymlinks,
    snapshot,
    type Snapshot,
} from '../common/adapters.js';
import { type Directory, MemoryDirectory, MemoryFilesystem } from '../common/memory.js';

/** The parts of `FileSystemFileHandle` the adapter uses. */
export interface OpfsFileHandle {
    readonly kind: 'file';
    getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }>;
    createWritable(): Promise<{ write(data: ArrayBuffer): Promise<void>; close(): Promise<void> }>;
}

/**
 * The parts of `FileSystemDirectoryHandle` the adapter uses, so the types need no DOM library.
 * A handle from `navigator.storage.getDirectory()` satisfies it.
 */
export interface OpfsDirectoryHandle {
    readonly kind: 'directory';
    getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandle>;
    getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>;
    removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/**
 * A directory in the Origin Private File System, loaded into memory with `loadOpfsCapability`.
 * Guest calls work on the loaded copy synchronously.
 */
export interface OpfsCapability extends Snapshot {
    handle: OpfsDirectoryHandle;
}

// Directory iteration is not in every version of TypeScript's DOM library.
type IterableDirectoryHandle = OpfsDirectoryHandle & {
    entries(): AsyncIterableIterator<[string, OpfsDirectoryHandle | OpfsFileHandle]>;
};

/**
 * OPFS has no symlinks. They are recorded in one hidden file at each root, in the same format
 * the Preview 2 shim uses, so both shims can share a directory.
 */
const SYMLINKS_FILE = '.__wasi_symlinks__.json';

async function readSymlinks(handle: OpfsDirectoryHandle): Promise<Record<string, string>> {
    try {
        const file = await (await handle.getFileHandle(SYMLINKS_FILE)).getFile();
        const parsed: unknown = JSON.parse(await file.text());
        return typeof parsed === 'object' && parsed !== null
            ? Object.fromEntries(
                  Object.entries(parsed).filter(([, target]) => typeof target === 'string'),
              )
            : {};
    } catch {
        return {};
    }
}

async function writeSymlinks(
    handle: OpfsDirectoryHandle,
    symlinks: Record<string, string>,
): Promise<void> {
    if (!Object.keys(symlinks).length) {
        await handle.removeEntry(SYMLINKS_FILE).catch(() => {});
        return;
    }
    await writeFile(handle, SYMLINKS_FILE, new TextEncoder().encode(JSON.stringify(symlinks)));
}

async function writeFile(
    handle: OpfsDirectoryHandle,
    name: string,
    bytes: Uint8Array,
): Promise<void> {
    const writable = await (await handle.getFileHandle(name, { create: true })).createWritable();
    await writable.write(bytes.slice().buffer as ArrayBuffer);
    await writable.close();
}

async function readTree(handle: OpfsDirectoryHandle, root = true): Promise<Directory> {
    const tree: Directory = {};
    for await (const [name, child] of (handle as IterableDirectoryHandle).entries()) {
        if (root && name === SYMLINKS_FILE) {
            continue;
        }
        tree[name] =
            child.kind === 'directory'
                ? await readTree(child as OpfsDirectoryHandle, false)
                : new Uint8Array(await (await (child as OpfsFileHandle).getFile()).arrayBuffer());
    }
    return tree;
}

async function writeTree(handle: OpfsDirectoryHandle, tree: Directory, root = true): Promise<void> {
    const kept = new Set(Object.keys(tree));
    if (root) {
        kept.add(SYMLINKS_FILE);
    }
    const stale: string[] = [];
    for await (const [name] of (handle as IterableDirectoryHandle).entries()) {
        if (!kept.has(name)) {
            stale.push(name);
        }
    }
    for (const name of stale) {
        await handle.removeEntry(name, { recursive: true });
    }
    for (const [name, entry] of Object.entries(tree)) {
        if (typeof entry === 'string' || entry instanceof Uint8Array) {
            const bytes = typeof entry === 'string' ? new TextEncoder().encode(entry) : entry;
            // A directory replaced by a file must be removed before the file can be created.
            await handle.getDirectoryHandle(name).then(
                () => handle.removeEntry(name, { recursive: true }),
                () => {},
            );
            await writeFile(handle, name, bytes);
        } else {
            await handle.getFileHandle(name).then(
                () => handle.removeEntry(name),
                () => {},
            );
            await writeTree(await handle.getDirectoryHandle(name, { create: true }), entry, false);
        }
    }
}

/** Load an OPFS directory into memory, ready to mount through `OpfsFilesystemAdapter`. */
export async function loadOpfsCapability(handle: OpfsDirectoryHandle): Promise<OpfsCapability> {
    const [tree, symlinks] = await Promise.all([readTree(handle), readSymlinks(handle)]);
    return { handle, tree, symlinks };
}

/**
 * Persists preopens to the Origin Private File System. Guests work on an in-memory copy, so every
 * call stays synchronous. Changes are written back after the guest returns control to the event
 * loop, batched into one pass. `flush()` writes immediately, and `dispose()` writes a final time
 * and stops automatic writes. Only file contents, directories and symlinks persist; times and
 * hard links do not.
 */
export class OpfsFilesystemAdapter implements FilesystemAdapter<OpfsCapability> {
    readonly #filesystem = new MemoryFilesystem(() => this.#schedule());
    readonly #roots = new Map<OpfsCapability, MemoryDirectory>();
    #scheduled = false;
    #disposed = false;
    #writing: Promise<void> = Promise.resolve();
    #disposal?: Promise<void>;

    getRoot(capability: OpfsCapability): MemoryDirectory {
        if (this.#disposed) {
            throw new Error('the OPFS adapter has been disposed');
        }
        let root = this.#roots.get(capability);
        if (!root) {
            root = this.#filesystem.directory(capability.tree);
            restoreSymlinks(root, capability.symlinks);
            this.#roots.set(capability, root);
            this.#scheduled = false;
        }
        return root;
    }

    #schedule(): void {
        if (this.#scheduled || this.#disposed) {
            return;
        }
        this.#scheduled = true;
        queueMicrotask(() => {
            if (this.#scheduled) {
                void this.flush().catch(() => {});
            }
        });
    }

    /** Write every mounted root, after any write already in progress. */
    flush(): Promise<void> {
        this.#scheduled = false;
        const roots = [...this.#roots].map(
            ([{ handle }, root]) => [handle, snapshot(root)] as const,
        );
        const writing = this.#writing
            .catch(() => {})
            .then(() =>
                Promise.all(
                    roots.map(async ([handle, { tree, symlinks }]) => {
                        await writeTree(handle, tree);
                        await writeSymlinks(handle, symlinks);
                    }),
                ),
            )
            .then(() => {});
        this.#writing = writing;
        return writing;
    }

    /** Stop automatic writes and wait for the final one. */
    dispose(): Promise<void> {
        if (!this.#disposal) {
            this.#disposal = this.flush();
            this.#disposed = true;
        }
        return this.#disposal;
    }
}
