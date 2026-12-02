import { Errno, Filetype, WasiError } from '@bytecodealliance/preview1-shim';

/**
 * Example of an application-owned filesystem adapter. Each root is one flat directory whose files
 * live in a `Map`, as a key-value store would hold them. It is test code, not a supported package.
 * The shim resolves paths and checks rights, so each method handles a single entry.
 */
export class KeyValueAdapter {
    stores = new Map();

    create(name, files = {}) {
        const store = { files: new Map(), inos: new Map(), next: 1n };
        for (const [key, value] of Object.entries(files)) {
            store.files.set(key, new TextEncoder().encode(value));
        }
        this.stores.set(name, store);
        return store;
    }

    getRoot(name) {
        const store = this.stores.get(name);
        if (!store) {
            throw new TypeError(`unknown store ${JSON.stringify(name)}`);
        }
        return new KeyValueDirectory(this, store);
    }
}

const fail = (errno) => {
    throw new WasiError(errno);
};

function times(stat) {
    return { ...stat, atime: 0n, mtime: 0n, ctime: 0n };
}

class KeyValueDirectory {
    kind = 'directory';
    type = Filetype.Directory;

    constructor(adapter, store) {
        this.backend = adapter;
        this.store = store;
    }

    ino(name) {
        if (!this.store.inos.has(name)) {
            this.store.inos.set(name, this.store.next++);
        }
        return this.store.inos.get(name);
    }

    stat() {
        return times({ dev: 7n, ino: 0n, type: this.type, nlink: 1n, size: 0n });
    }

    setTimes() {}

    same(other) {
        return other instanceof KeyValueDirectory && other.store === this.store;
    }

    lookup(name) {
        return this.store.files.has(name) ? new KeyValueFile(this, name) : undefined;
    }

    verify() {}

    openDirectory() {
        return this;
    }

    listing() {
        return [
            ['.', 0n, Filetype.Directory],
            ['..', 0n, Filetype.Directory],
            ...[...this.store.files.keys()].map((name) => [name, this.ino(name), Filetype.Regular]),
        ];
    }

    isEmpty() {
        return this.store.files.size === 0;
    }

    exists() {
        return true;
    }

    contains(other) {
        return this.same(other);
    }

    createFile(name) {
        this.store.files.set(name, new Uint8Array());
        return new KeyValueFile(this, name);
    }

    createDirectory() {
        fail(Errno.Perm);
    }

    createSymlink() {
        fail(Errno.Perm);
    }

    link() {
        fail(Errno.Perm);
    }

    remove(name) {
        this.store.files.delete(name);
        this.store.inos.delete(name);
    }

    rename(name, _node, to, toName) {
        const data = this.store.files.get(name);
        this.remove(name);
        to.store.files.set(toName, data);
    }

    sync() {}
    close() {}
}

class KeyValueFile {
    type = Filetype.Regular;
    kind = 'file';

    constructor(directory, name) {
        this.directory = directory;
        this.name = name;
        this.backend = directory.backend;
    }

    get data() {
        return this.directory.store.files.get(this.name) ?? new Uint8Array();
    }

    stat() {
        const ino = this.directory.ino(this.name);
        return times({ dev: 7n, ino, type: this.type, nlink: 1n, size: BigInt(this.data.length) });
    }

    setTimes() {}

    same(other) {
        return (
            other instanceof KeyValueFile &&
            other.directory.same(this.directory) &&
            other.name === this.name
        );
    }

    open(_read, _write, truncate) {
        if (truncate) {
            this.resize(0n);
        }
        return this;
    }

    read(into, offset) {
        const chunk = this.data.subarray(Number(offset), Number(offset) + into.length);
        into.set(chunk);
        return chunk.length;
    }

    write(from, offset) {
        const end = Number(offset) + from.length;
        if (end > this.data.length) {
            this.resize(BigInt(end));
        }
        this.data.set(from, Number(offset));
        return from.length;
    }

    size() {
        return BigInt(this.data.length);
    }

    resize(size) {
        const next = new Uint8Array(Number(size));
        next.set(this.data.subarray(0, next.length));
        this.directory.store.files.set(this.name, next);
    }

    sync() {}
    advise() {}
    close() {}
}
