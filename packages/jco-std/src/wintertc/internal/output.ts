/**
 * Byte output to `wasi:cli/stdout@0.3.0` and `wasi:cli/stderr@0.3.0`, used by `console` and the
 * uncaught-exception reporter.
 *
 * Each target is one long-lived `stream<u8>`, passed to `write-via-stream` on first use and fed from
 * a queue, so writes stay in order even though `console` writes synchronously. Output written while
 * the component is being initialized (componentize-qjs snapshots module top-level code at build
 * time) is sent during the first export call. Output is best-effort: if the host stops reading,
 * further output is discarded.
 */
import { writeViaStream as writeStdout } from "wasi:cli/stdout@0.3.0";
import { writeViaStream as writeStderr } from "wasi:cli/stderr@0.3.0";

import { concatBytes } from "./utf8.js";
import { readFuture, toByteStream } from "./wit.js";

/** Where output goes. */
export type OutputTarget = "stdout" | "stderr";

/**
 * One output target, as the async iterator the runtime lowers into a `stream<u8>`. The runtime asks
 * for the next chunk only after the host has taken the previous one, which is how `flush` knows the
 * output has arrived.
 */
class OutputChannel implements AsyncIterator<Uint8Array, undefined>, AsyncIterable<Uint8Array> {
  private readonly target: OutputTarget;
  private queue: Uint8Array[] = [];
  private opened: boolean = false;
  private failed: boolean = false;
  /** Whether a chunk has been handed to the runtime and not yet taken by the host. */
  private inFlight: boolean = false;
  /** The runtime's pending request for the next chunk, if it is waiting. */
  private waiting: ((result: IteratorResult<Uint8Array, undefined>) => void) | null = null;
  /** Callers of `flush` waiting for the queue to drain. */
  private flushed: (() => void)[] = [];

  /**
   * @param target - `"stdout"` or `"stderr"`.
   */
  constructor(target: OutputTarget) {
    this.target = target;
  }

  /**
   * Queue `bytes`, opening the stream on first use.
   *
   * @param bytes - The bytes, which the caller must not change afterwards.
   */
  push(bytes: Uint8Array): void {
    if (this.failed || bytes.length === 0) {
      return;
    }
    this.queue.push(bytes);
    if (!this.opened) {
      // Open from a microtask: calling `write-via-stream` while the component is being
      // initialized traps, but microtasks queued then run during the first export call.
      this.opened = true;
      Promise.resolve().then(() => this.open(), ignore);
    }
    const waiting = this.waiting;
    if (waiting !== null) {
      this.waiting = null;
      waiting(this.take());
    }
  }

  /**
   * Resolve once everything queued so far has been taken by the host (or the host stopped
   * reading).
   *
   * @returns A promise that settles when the queue is drained.
   */
  flush(): Promise<void> {
    if (this.isIdle()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.flushed.push(resolve);
    });
  }

  /**
   * Called by the runtime when the host has taken the previous chunk and the stream wants more.
   *
   * @returns The next chunk, once there is one.
   */
  next(): Promise<IteratorResult<Uint8Array, undefined>> {
    this.inFlight = false;
    if (this.queue.length > 0) {
      return Promise.resolve(this.take());
    }
    this.settleFlushes();
    return new Promise<IteratorResult<Uint8Array, undefined>>((resolve) => {
      this.waiting = resolve;
    });
  }

  /**
   * This object is its own async iterator.
   *
   * @returns This channel.
   */
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array, undefined> {
    return this;
  }

  /** Pass this channel to `write-via-stream`, and stop writing if the host reports an error. */
  private open(): void {
    try {
      const bytes = toByteStream(this);
      const done = this.target === "stderr" ? writeStderr(bytes) : writeStdout(bytes);
      // The future settles only if the stream ends, which here means the host stopped reading.
      readFuture(done).then(
        () => this.fail(),
        () => this.fail(),
      );
    } catch {
      this.fail();
    }
  }

  /**
   * Hand the whole queue to the runtime as one chunk.
   *
   * @returns The iterator result.
   */
  private take(): IteratorResult<Uint8Array, undefined> {
    const chunk = concatBytes(this.queue);
    this.queue = [];
    this.inFlight = true;
    return { done: false, value: chunk };
  }

  /**
   * Whether nothing is queued or in flight.
   *
   * @returns Whether the channel is idle.
   */
  private isIdle(): boolean {
    return this.failed || (this.queue.length === 0 && !this.inFlight);
  }

  /** Resolve pending flushes if the channel is idle. */
  private settleFlushes(): void {
    if (!this.isIdle()) {
      return;
    }
    const flushed = this.flushed;
    this.flushed = [];
    for (const resolve of flushed) {
      resolve();
    }
  }

  /** Discard output from now on, since console output is best-effort, and release waiters. */
  private fail(): void {
    this.failed = true;
    this.queue = [];
    this.settleFlushes();
  }
}

/** Swallow a rejection that nobody can observe. */
function ignore(): void {}

let stdout: OutputChannel | null = null;
let stderr: OutputChannel | null = null;

/**
 * The channel for a target, created on first use.
 *
 * @param target - `"stdout"` or `"stderr"`.
 * @returns The channel.
 */
function channel(target: OutputTarget): OutputChannel {
  if (target === "stderr") {
    if (stderr === null) {
      stderr = new OutputChannel("stderr");
    }
    return stderr;
  }
  if (stdout === null) {
    stdout = new OutputChannel("stdout");
  }
  return stdout;
}

/**
 * Queue bytes for stdout or stderr. Writes to one target arrive in call order.
 *
 * @param target - `"stdout"` or `"stderr"`.
 * @param bytes - The bytes.
 */
export function writeOutput(target: OutputTarget, bytes: Uint8Array): void {
  channel(target).push(bytes);
}

/**
 * Wait until all `console` output written so far has reached the host.
 *
 * Non-standard: neither the Console standard nor WinterTC has it. It exists because WASI 0.3 has no
 * synchronous write: `wasi:cli/stdout` and `wasi:cli/stderr` only offer `write-via-stream`, which
 * the host reads from asynchronously. `console` methods are synchronous, so they can only queue
 * output. A host may stop running a component as soon as its `wasi:cli/run` export returns
 * (`wasmtime run` does), dropping output the host hasn't read yet. A command therefore awaits
 * `flushOutput()` before `run` returns. Hosts that keep running a component's pending work after an
 * export returns (such as `wasmtime serve` for `wasi:http/handler`) don't need it.
 *
 * @returns A promise that settles once stdout and stderr are flushed.
 */
export async function flushOutput(): Promise<void> {
  await Promise.all([
    stdout === null ? undefined : stdout.flush(),
    stderr === null ? undefined : stderr.flush(),
  ]);
}
