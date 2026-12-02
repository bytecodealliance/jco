import { decodable } from '../common/abi.js';
import { bytesInput, type DeviceIO } from '../common/descriptors.js';
import type { Directory } from '../common/memory.js';
import { monotonic } from '../common/poll.js';
import {
    type Platform,
    type SandboxConfig as Sandbox,
    WASIShimBase,
    type WASIShimConfig as Config,
} from '../common/wasi.js';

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
} from './opfs.js';
export type WASIShimConfig = Config<Directory>;
export type SandboxConfig = Sandbox<Directory>;

/** Console methods print whole lines, while a single UTF-8 sequence can span WASI writes. */
function consoleSink(print: (line: string) => void): DeviceIO {
    const decoder = new TextDecoder();
    let pending = '';
    return {
        write(bytes) {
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

export function isDirectoryTree(value: unknown): value is Directory {
    return typeof value === 'object' && value !== null && !ArrayBuffer.isView(value);
}

/** In-memory preopens, console output and no default input. */
export const memoryPlatform: Platform<Directory> = {
    mount(value, memory, name) {
        if (!isDirectoryTree(value)) {
            throw new TypeError(`preopen ${JSON.stringify(name)} must be a directory object`);
        }
        return memory.directory(value);
    },
    stdin: () => bytesInput(new Uint8Array()),
    output: (fd) => consoleSink((line) => (fd === 1 ? console.log(line) : console.error(line))),
    /**
     * Browsers expose no CPU-time counter. A synchronous guest holds its thread while it runs, so
     * the time elapsed since the host was created bounds its CPU time from above.
     */
    cpuClock() {
        const epoch = monotonic();
        return () => monotonic() - epoch;
    },
};

/** A WASI Preview 1 host with an in-memory filesystem. It behaves the same on every platform. */
export class WASIShim extends WASIShimBase<Directory> {
    constructor(config: WASIShimConfig = {}) {
        super(config, memoryPlatform);
    }
}
