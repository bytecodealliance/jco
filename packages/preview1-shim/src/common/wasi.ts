import { Errno, GuestMemory, StringVector, WasiError } from './abi.js';
import type { FilesystemConfig } from './adapters.js';
import { bytesInput, Device, type DeviceIO, DescriptorTable } from './descriptors.js';
import { fdImports } from './fds.js';
import type { WASIImports } from './imports.js';
import { MemoryFilesystem } from './memory.js';
import { pathImports } from './paths.js';
import { clockTime, type CpuClock, poll } from './poll.js';
import type { DirectoryNode } from './vfs.js';

/** What the guest can see of its environment. Everything defaults to empty. */
export interface SandboxConfig<Mount> {
    /** Command-line arguments, including the program name. */
    args?: readonly string[];
    /** Environment variables visible to the guest. */
    env?: Readonly<Record<string, string>>;
    /** Map guest mount names to directories. */
    preopens?: Readonly<Record<string, Mount>>;
}

export interface WASIShimConfig<Mount> {
    /** Arguments, environment variables and preopens for the guest. */
    sandbox?: SandboxConfig<Mount>;
    /**
     * More preopens, from application-chosen storage such as `OpfsFilesystemAdapter` or a
     * custom `FilesystemAdapter`. Names must not repeat those in `sandbox.preopens`.
     */
    filesystem?: FilesystemConfig;
    /** A finite byte stream. Reads after the last byte succeed with zero bytes. */
    stdin?: Uint8Array;
    /** Receives a borrowed view synchronously. Copy to retain it after returning. */
    stdout?: (bytes: Uint8Array) => void;
    stderr?: (bytes: Uint8Array) => void;
}

/** What differs between hosts. Everything a guest can observe through the ABI is shared. */
export interface Platform<Mount> {
    mount(value: Mount, memory: MemoryFilesystem, name: string): DirectoryNode;
    stdin(): DeviceIO;
    output(fd: 1 | 2): DeviceIO;
    cpuClock(): CpuClock;
}

class ProcessExit extends Error {
    constructor(
        readonly code: number,
        readonly owner: object,
    ) {
        super(`WASI exited with status ${code}`);
    }
}

/** Keep ABI failures distinct from exceptions thrown by user-provided host callbacks. */
function bindImports<T extends Record<string, (...args: never[]) => number>>(
    memory: GuestMemory,
    imports: T,
) {
    type Bound = { [K in keyof T]: (...args: Parameters<T[K]>) => number };
    const bound = {} as Bound;
    for (const name in imports) {
        const call = imports[name];
        bound[name] = (...args: Parameters<T[typeof name]>) => {
            memory.refresh();
            try {
                return call(...args);
            } catch (error) {
                if (error instanceof WasiError) {
                    return error.errno;
                }
                throw error;
            }
        };
    }
    return bound;
}

/** One synchronous WASI Preview 1 environment, bound to one command or reactor. */
export class WASIShimBase<Mount> {
    private readonly memory = new GuestMemory();
    private readonly table: DescriptorTable;
    readonly wasiImport: WASIImports;

    constructor(config: WASIShimConfig<Mount>, platform: Platform<Mount>) {
        const sandbox = config.sandbox ?? {};
        const args = new StringVector(sandbox.args ?? []);
        const env = new StringVector(
            Object.entries(sandbox.env ?? {}).map(([key, value]) => {
                if (key.includes('=')) {
                    throw new TypeError('environment key contains =');
                }
                return `${key}=${value}`;
            }),
        );
        const memory = this.memory;
        const cpu = platform.cpuClock();
        const files = new MemoryFilesystem();
        const output = (fd: 1 | 2, write?: (bytes: Uint8Array) => void) =>
            new Device(files.id(), write ? { write } : platform.output(fd));
        const mounts: [string, DirectoryNode][] = [];
        const mount = (name: string, root: () => DirectoryNode) => {
            if (name.includes('\0')) {
                throw new TypeError('preopen name contains NUL');
            }
            if (mounts.some(([existing]) => existing === name)) {
                throw new TypeError(`preopen ${JSON.stringify(name)} is configured twice`);
            }
            mounts.push([name, root()]);
        };
        for (const [name, value] of Object.entries(sandbox.preopens ?? {})) {
            mount(name, () => platform.mount(value, files, name));
        }
        const { adapter, preopens: stored = {} } = config.filesystem ?? {};
        for (const [name, capability] of Object.entries(stored)) {
            mount(name, () => adapter!.getRoot(capability));
        }
        const table = new DescriptorTable(
            [
                new Device(
                    files.id(),
                    config.stdin ? bytesInput(new Uint8Array(config.stdin)) : platform.stdin(),
                ),
                output(1, config.stdout),
                output(2, config.stderr),
            ],
            mounts,
        );
        this.table = table;
        const socket = (fd: number) => {
            table.get(fd);
            return Errno.Notsock;
        };

        this.wasiImport = {
            ...bindImports(memory, {
                ...fdImports(memory, table),
                ...pathImports(memory, table),
                args_sizes_get: (count: number, size: number) => args.sizes(memory, count, size),
                args_get: (table: number, data: number) => args.write(memory, table, data),
                environ_sizes_get: (count: number, size: number) => env.sizes(memory, count, size),
                environ_get: (table: number, data: number) => env.write(memory, table, data),
                clock_time_get(id: number, _precision: bigint, out: number) {
                    memory.view.setBigUint64(memory.range(out, 8), clockTime(id, cpu), true);
                    return Errno.Success;
                },
                clock_res_get(id: number, out: number) {
                    if (id >>> 0 > 3) {
                        return Errno.Inval;
                    }
                    memory.view.setBigUint64(memory.range(out, 8), 1_000_000n, true);
                    return Errno.Success;
                },
                poll_oneoff: (input: number, out: number, count: number, used: number) =>
                    poll(memory, table, cpu, input, out, count, used),
                random_get(ptr: number, len: number) {
                    const bytes = memory.slice(ptr, len);
                    if (!globalThis.crypto?.getRandomValues) {
                        return Errno.Nosys;
                    }
                    // Web Crypto limits each request to 64 KiB and rejects shared views.
                    const direct =
                        bytes.buffer instanceof ArrayBuffer
                            ? (bytes as Uint8Array<ArrayBuffer>)
                            : undefined;
                    const scratch = direct
                        ? undefined
                        : new Uint8Array(Math.min(bytes.length, 65_536));
                    for (let start = 0; start < bytes.length; start += 65_536) {
                        const end = Math.min(start + 65_536, bytes.length);
                        if (direct) {
                            crypto.getRandomValues(direct.subarray(start, end));
                        } else {
                            bytes.set(
                                crypto.getRandomValues(scratch!.subarray(0, end - start)),
                                start,
                            );
                        }
                    }
                    return Errno.Success;
                },
                sched_yield: () => Errno.Success,
                proc_raise: (_signal: number) => Errno.Nosys,
                sock_accept: (fd: number, _flags: number, _out: number) => socket(fd),
                sock_recv: (
                    fd: number,
                    _iovs: number,
                    _count: number,
                    _flags: number,
                    _used: number,
                    _outFlags: number,
                ) => socket(fd),
                sock_send: (
                    fd: number,
                    _iovs: number,
                    _count: number,
                    _flags: number,
                    _used: number,
                ) => socket(fd),
                sock_shutdown: (fd: number, _how: number) => socket(fd),
            }),
            proc_exit: (code: number): never => {
                throw new ProcessExit(code >>> 0, this);
            },
        };
    }

    getImportObject(): { wasi_snapshot_preview1: WASIImports } {
        return { wasi_snapshot_preview1: this.wasiImport };
    }

    /**
     * Emit output held back by the default sinks, such as an unterminated console line in a
     * browser. `start()` does this on exit. Reactors call it after an export returns when partial
     * lines must appear immediately.
     */
    flush(): void {
        this.table.flush();
    }

    /**
     * Read an owned copy of a file below a mount, including files written by a completed guest.
     * Throws an `Error` with a Node-style `code` such as `ENOENT`, `EISDIR` or `ENOTCAPABLE`.
     */
    readFile(mount: string, path: string): Uint8Array {
        return this.table.readFile(mount, path);
    }

    private bind(instance: WebAssembly.Instance): void {
        const { memory } = instance.exports;
        if (!(memory instanceof WebAssembly.Memory)) {
            throw new TypeError('guest must export memory');
        }
        this.memory.bind(memory);
    }

    /** Invoke the command entry point and return its unsigned exit status. */
    start(instance: WebAssembly.Instance): number {
        const { _start, _initialize } = instance.exports;
        if (typeof _start !== 'function' || _initialize !== undefined) {
            throw new TypeError('expected a command with a _start export');
        }
        this.bind(instance);
        try {
            _start();
            return 0;
        } catch (error) {
            if (error instanceof ProcessExit && error.owner === this) {
                return error.code;
            }
            throw error;
        } finally {
            this.table.flush();
            this.table.closeFiles();
        }
    }

    /** Bind reactor memory and run its optional one-time initializer. */
    initialize(instance: WebAssembly.Instance): void {
        const { _start, _initialize } = instance.exports;
        if (
            _start !== undefined ||
            (_initialize !== undefined && typeof _initialize !== 'function')
        ) {
            throw new TypeError('expected a reactor with an optional _initialize function');
        }
        this.bind(instance);
        _initialize?.();
    }
}
