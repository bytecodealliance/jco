/**
 * The WPT runner's own use of WASI inside the component: its command-line arguments, result lines
 * on stdout, and sleeps for per-file timeouts. It talks to `wasi:*@0.3.0` directly so that it keeps
 * working when the APIs under test (`console`, timers, `TextEncoder`, …) are broken or patched by
 * a test.
 *
 * The runner only runs inside componentize-qjs components, so this follows componentize-qjs's
 * conventions: a `stream<u8>` argument is an async iterable of `Uint8Array` chunks, a returned
 * future is read with `read()`, and an async import call's promise has `cancel()`.
 */
import { getArguments } from "wasi:cli/environment@0.3.0";
import { writeViaStream } from "wasi:cli/stdout@0.3.0";
import { waitFor } from "wasi:clocks/monotonic-clock@0.3.0";

/** Nanoseconds per millisecond. */
const NS_PER_MS = 1_000_000;

/** Captured before any test runs, since tests may patch `Promise.prototype.then`. */
const promiseThen = Promise.prototype.then;
const apply = Reflect.apply;

/** A future under componentize-qjs. */
interface QjsFuture<T> {
  read(): Promise<T>;
}

/**
 * The command-line arguments after the program name.
 *
 * @returns The arguments.
 */
export function commandArguments(): string[] {
  return getArguments().slice(1);
}

/**
 * Resolve after `ms` milliseconds on `wasi:clocks/monotonic-clock.wait-for`, independently of the
 * timers under test.
 *
 * @param ms - The delay.
 * @returns A promise that settles after the delay; `cancel()` ends the host wait early and leaves
 *   the promise pending.
 */
export function sleep(ms: number): { done: Promise<void>; cancel(): void } {
  const call = waitFor(BigInt(Math.max(0, Math.ceil(ms * NS_PER_MS))));
  let cancelled = false;
  const done = new Promise<void>((resolve) => {
    apply(promiseThen, call, [
      (): void => {
        if (!cancelled) {
          resolve();
        }
      },
      (): undefined => undefined,
    ]);
  });
  return {
    done,
    cancel(): void {
      if (!cancelled) {
        cancelled = true;
        (call as { cancel?(): void }).cancel?.();
      }
    },
  };
}

/**
 * Encode an ASCII string as bytes. Result lines are pure ASCII (see `runner.ts`), so this is all
 * the encoding the runner needs.
 *
 * @param text - The string; code units above 0x7f are replaced with `?`.
 * @returns Its bytes.
 */
function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i] = code < 0x80 ? code : 0x3f;
  }
  return bytes;
}

/**
 * Lines written to stdout through one `write-via-stream` call of the runner's own. Each line is
 * one chunk, so it isn't interleaved with output that the code under test writes through its own
 * stream.
 */
export class StdoutLines {
  #queue: Uint8Array[] = [];
  #closed: boolean = false;
  /** Whether the chunk generator is waiting for a line (so everything before has been taken). */
  #idle: boolean = false;
  #wake: (() => void) | null = null;
  #drained: (() => void)[] = [];
  #result: Promise<unknown> | null = null;

  /**
   * Queue a line, opening the stream on first use. Must be called during an export call.
   *
   * @param line - The line, ASCII only, without its newline.
   */
  write(line: string): void {
    if (this.#closed) {
      return;
    }
    this.#queue.push(asciiBytes(`${line}\n`));
    if (this.#result === null) {
      const future = writeViaStream(this.#chunks() as unknown as AsyncIterable<number>);
      this.#result = (future as unknown as QjsFuture<unknown>).read().catch(() => undefined);
    }
    this.#idle = false;
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  /**
   * Wait until the host has taken every line written so far.
   *
   * @returns A promise that settles once the queue is drained.
   */
  flush(): Promise<void> {
    if (this.#result === null || (this.#idle && this.#queue.length === 0)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#drained.push(resolve);
    });
  }

  /**
   * End the stream and wait until the host has taken every line.
   *
   * @returns A promise that settles once the output is written.
   */
  async close(): Promise<void> {
    await this.flush();
    this.#closed = true;
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
    await this.#result;
  }

  /**
   * The stream's chunks: queued lines until `close`. The runtime asks for the next chunk only
   * once the host has taken the previous one, which is how `flush` knows the lines have arrived.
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
      this.#idle = true;
      const drained = this.#drained;
      this.#drained = [];
      for (const resolve of drained) {
        resolve();
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }
}

/**
 * Decode base64 without the `atob` under test.
 *
 * @param text - Base64 text with padding.
 * @returns The bytes.
 */
export function decodeBase64(text: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = text.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < clean.length; i++) {
    value = (value << 6) | alphabet.indexOf(clean[i]!);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 0xff;
    }
  }
  return out;
}
