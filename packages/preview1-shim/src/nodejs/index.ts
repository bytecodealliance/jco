import { memoryPlatform } from '../browser/index.js';
import type { Directory } from '../common/memory.js';
import {
    type Platform,
    type SandboxConfig as Sandbox,
    WASIShimBase,
    type WASIShimConfig as Config,
} from '../common/wasi.js';
import { HostDirectory, processInput, processOutput } from './host.js';

export type { WASIImports } from '../common/imports.js';
export type { Directory } from '../common/memory.js';

export {
    type FilesystemAdapter,
    type FilesystemConfig,
    InMemoryFilesystemAdapter,
} from '../common/adapters.js';
export { Errno, Filetype, WasiError } from '../common/abi.js';
export type {
    DirectoryNode,
    FileHandle,
    FileNode,
    Node as FilesystemNode,
    Stat,
    SymlinkNode,
    TimeChange,
} from '../common/vfs.js';
export {
    loadOpfsCapability,
    type OpfsCapability,
    type OpfsDirectoryHandle,
    type OpfsFileHandle,
    OpfsFilesystemAdapter,
} from '../browser/opfs.js';

/** A preopen is either an in-memory directory tree or the path of a host directory. */
export type WASIShimConfig = Config<Directory | string>;
export type SandboxConfig = Sandbox<Directory | string>;

/** Host directories, the process's standard streams and its CPU time. */
export const nodePlatform: Platform<Directory | string> = {
    mount(value, memory, name) {
        return typeof value === 'string'
            ? HostDirectory.mount(value)
            : memoryPlatform.mount(value, memory, name);
    },
    stdin: () => processInput(0),
    output: (fd) => processOutput(fd),
    cpuClock: () => () => {
        const { user, system } = process.cpuUsage();
        return BigInt(user + system) * 1000n;
    },
};

/**
 * A WASI Preview 1 host for Node.js. It shares every guest-visible behavior with the in-memory
 * host and adds host directories as preopens.
 */
export class WASIShim extends WASIShimBase<Directory | string> {
    constructor(config: WASIShimConfig = {}) {
        super(config, nodePlatform);
    }
}
