/**
 * The harness's own use of WASI: writing result lines to stdout, reading the monotonic clock and
 * sleeping. It talks to `wasi:*@0.3.0` directly so that it doesn't depend on the APIs under test.
 *
 * The harness only runs inside componentize-qjs components, so it uses componentize-qjs's
 * conventions: a `stream<u8>` argument is an async iterable of `Uint8Array` chunks, a returned
 * future is read with `read()`, and an async import call's promise has `cancel()`.
 */
import { now, waitFor } from "wasi:clocks/monotonic-clock@0.3.0";
import { writeViaStream } from "wasi:cli/stdout@0.3.0";

/** Nanoseconds per millisecond. */
const NS_PER_MS = 1_000_000;

/** A future under componentize-qjs. */
interface QjsFuture<T> {
  read(): Promise<T>;
}

/**
 * Milliseconds on the monotonic clock, from an arbitrary origin.
 *
 * @returns The current reading.
 */
export function monotonicMs(): number {
  return Number(now()) / NS_PER_MS;
}

/** A sleep that can be cancelled. */
export interface Sleep {
  /** Settles after the delay; never settles once cancelled. */
  readonly done: Promise<void>;
  /** Cancel the host wait. */
  cancel(): void;
}

/**
 * Sleep on `wasi:clocks/monotonic-clock.wait-for`.
 *
 * @param ms - The delay in milliseconds.
 * @returns The pending sleep.
 */
export function sleep(ms: number): Sleep {
  const call = waitFor(BigInt(Math.max(0, Math.ceil(ms * NS_PER_MS))));
  let cancelled = false;
  const done = new Promise<void>((resolve) => {
    call.then(
      () => {
        if (!cancelled) {
          resolve();
        }
      },
      () => undefined,
    );
  });
  return {
    done,
    cancel(): void {
      if (cancelled) {
        return;
      }
      cancelled = true;
      (call as { cancel?(): void }).cancel?.();
    },
  };
}

/**
 * Encode a string as UTF-8, replacing lone surrogates with U+FFFD. The harness can't rely on the
 * `TextEncoder` under test.
 *
 * @param text - The string.
 * @returns Its UTF-8 bytes.
 */
export function utf8Encode(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/**
 * Lines written to stdout through one `write-via-stream` call. Each line is one chunk, so it
 * isn't interleaved with output that the code under test writes through its own stream.
 */
export class StdoutLines {
  #queue: Uint8Array[] = [];
  #closed: boolean = false;
  #wake: (() => void) | null = null;
  #result: Promise<unknown> | null = null;

  /**
   * Queue a line, opening the stream on first use. Must be called during an export call.
   *
   * @param line - The line, without its newline.
   */
  write(line: string): void {
    if (this.#closed) {
      return;
    }
    this.#queue.push(utf8Encode(`${line}\n`));
    if (this.#result === null) {
      const future = writeViaStream(this.#chunks() as unknown as AsyncIterable<number>);
      this.#result = (future as unknown as QjsFuture<unknown>).read().catch(() => undefined);
    }
    this.#notify();
  }

  /**
   * End the stream and wait until the host has taken every line.
   *
   * @returns A promise that settles once the output is written.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#notify();
    await this.#result;
  }

  /** Wake the chunk generator if it is waiting. */
  #notify(): void {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  /**
   * The stream's chunks: queued lines until `close`.
   *
   * @yields Each line's bytes.
   */
  async *#chunks(): AsyncGenerator<Uint8Array, void, undefined> {
    for (;;) {
      const next = this.#queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.#closed) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }
}
