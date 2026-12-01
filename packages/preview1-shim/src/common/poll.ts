import { Errno, fail, GuestMemory, rights, WasiError } from './abi.js';
import { DescriptorTable } from './descriptors.js';
import { realtime } from './vfs.js';

const hrtime = (globalThis as { process?: { hrtime?: { bigint?: () => bigint } } }).process?.hrtime
    ?.bigint;

/** Nanoseconds from an arbitrary origin. Server runtimes expose an integer clock directly. */
export const monotonic: () => bigint = hrtime
    ? () => hrtime()
    : () => BigInt(Math.floor(performance.now() * 1_000_000));

/** Reads the process and thread CPU-time clocks, in nanoseconds. */
export type CpuClock = () => bigint;

export function clockTime(id: number, cpu: CpuClock): bigint {
    switch (id) {
        case 0:
            return realtime();
        case 1:
            return monotonic();
        case 2:
        case 3:
            return cpu();
        default:
            return fail(Errno.Inval);
    }
}

interface Event {
    userdata: bigint;
    type: number;
    error: Errno;
    bytes: bigint;
    clock?: { id: number; deadline: bigint };
}

/** Files and finite stdin are always ready, including at EOF. Errors belong to individual events. */
function fdAvailable(table: DescriptorTable, fd: number, reading: boolean): bigint {
    const descriptor = table.get(fd, rights.poll | (reading ? rights.read : rights.write));
    const { node, offset } = descriptor;
    if (!reading) {
        return 0n;
    }
    if (node.kind === 'device') {
        return node.io.available?.(offset) ?? 0n;
    }
    if (node.kind === 'file') {
        const size = node.size();
        return offset < size ? size - offset : 0n;
    }
    return 0n;
}

let sleeper: Int32Array | undefined;

/** Atomics.wait can sleep in eligible workers. A browser UI thread cannot block on a timer. */
function sleep(duration: bigint): void {
    if (typeof SharedArrayBuffer === 'undefined') {
        fail(Errno.Notsup);
    }
    sleeper ??= new Int32Array(new SharedArrayBuffer(4));
    try {
        Atomics.wait(sleeper, 0, 0, Math.min(Number(duration) / 1_000_000, 2_147_483_647));
    } catch (error) {
        if (error instanceof TypeError) {
            fail(Errno.Notsup);
        }
        throw error;
    }
}

export function poll(
    memory: GuestMemory,
    table: DescriptorTable,
    cpu: CpuClock,
    input: number,
    out: number,
    count: number,
    used: number,
) {
    count >>>= 0;
    if (!count) {
        fail(Errno.Inval);
    }
    input = memory.range(input, count * 48);
    out = memory.range(out, count * 32);
    used = memory.range(used, 4);
    const events: Event[] = [];
    const view = memory.view;
    for (let index = 0; index < count; index++, input += 48) {
        const type = view.getUint8(input + 8);
        if (type > 2) {
            fail(Errno.Inval);
        }
        const event: Event = {
            userdata: view.getBigUint64(input, true),
            type,
            error: Errno.Success,
            bytes: 0n,
        };
        const id = view.getUint32(input + 16, true);
        try {
            if (type === 0) {
                const flags = view.getUint16(input + 40, true);
                if (flags & ~1) {
                    fail(Errno.Inval);
                }
                const now = clockTime(id, cpu);
                const timeout = view.getBigUint64(input + 24, true);
                event.clock = { id, deadline: flags ? timeout : now + timeout };
            } else {
                event.bytes = fdAvailable(table, id, type === 1);
            }
        } catch (error) {
            if (!(error instanceof WasiError)) {
                throw error;
            }
            event.error = error.errno;
        }
        events.push(event);
    }

    for (;;) {
        let written = 0;
        let delay: bigint | undefined;
        for (const event of events) {
            if (event.clock) {
                const remaining = event.clock.deadline - clockTime(event.clock.id, cpu);
                if (remaining > 0n) {
                    if (delay === undefined || remaining < delay) {
                        delay = remaining;
                    }
                    continue;
                }
            }
            const target = out + written++ * 32;
            view.setBigUint64(target, event.userdata, true);
            view.setUint16(target + 8, event.error, true);
            view.setUint8(target + 10, event.type);
            view.setBigUint64(target + 16, event.bytes, true);
            view.setUint16(target + 24, 0, true);
        }
        if (written) {
            view.setUint32(used, written, true);
            return Errno.Success;
        }
        sleep(delay!);
    }
}
