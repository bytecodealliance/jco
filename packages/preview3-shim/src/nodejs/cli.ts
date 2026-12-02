import process from "node:process";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { StreamReader, readableByteStreamFromReader } from "./stream.js";
import { future } from "./future.js";

import * as cliV2 from "@bytecodealliance/preview2-shim/cli";

type Preview2NodeCli = typeof cliV2 & {
  _appendEnv: (env: Record<string, string>) => void;
  _setTerminalStdin: (terminalStdin: unknown) => void;
  _setTerminalStdout: (terminalStdout: unknown) => void;
  _setTerminalStderr: (terminalStderr: unknown) => void;
};

const nodeCliV2 = cliV2 as Preview2NodeCli;

export const {
  _appendEnv,
  _setEnv,
  _setArgs,
  _setCwd,
  _setTerminalStdin,
  _setTerminalStdout,
  _setTerminalStderr,
  exit,
  terminalInput,
  terminalOutput,
  terminalStdin,
  terminalStdout,
  terminalStderr,
} = nodeCliV2;

// `wasi:cli/environment` renamed `initial-cwd` to `get-initial-cwd` between
// p2 and p3. Adapt the p2-shim shape to the p3 WIT member name while
// re-exporting the unchanged members.
export const environment = {
  getEnvironment: cliV2.environment.getEnvironment,
  getArguments: cliV2.environment.getArguments,
  getInitialCwd: cliV2.environment.initialCwd,
};

type OutputWrite = { close: () => void; finished: Promise<unknown> };

/** Wait for the Node destination to acknowledge writes queued before this barrier. */
function flush(writable: Writable) {
  return new Promise<void>((resolve, reject) => {
    writable.write(new Uint8Array(0), (err) => (err ? reject(err) : resolve()));
  });
}

/** Track active transfers and expose lifecycle helpers for one Node output destination. */
export function createOutput(name: "stdout" | "stderr", destination: () => Writable) {
  const writes = new Set<OutputWrite>();
  return {
    /** Write a stream and report completion or an I/O error. */
    async writeViaStream(streamReader) {
      return writeViaStream(streamReader, destination(), `${name} stream`, writes);
    },
    /** Wait for writes queued on the Node destination without closing the reader. */
    _flush() {
      return flush(destination());
    },
    /** Close active host readers and drain output after the producer has stopped. */
    async _shutdown() {
      const pending = [...writes];
      for (const write of pending) {
        write.close();
      }
      await Promise.all(pending.map((write) => write.finished));
      await flush(destination());
    },
  };
}

/** Wait for writes currently queued on both Node output destinations. */
export async function _flush() {
  await Promise.all([stdout._flush(), stderr._flush()]);
}

/** Shut down both output readers and drain their accepted writes. */
export async function _shutdown() {
  await Promise.all([stdout._shutdown(), stderr._shutdown()]);
}

/** The error Node.js reports for a stream that closed before it finished. */
function prematureClose() {
  return Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
}

/** Destinations that carry `ignoreError`. */
const guarded = new WeakSet<Writable>();

/** Keep an error that write results already report from being raised as unhandled. */
function ignoreError() {}

/**
 * Forward writes to a destination that outlives the transfer.
 *
 * A pipeline that ends in the destination itself, told not to end it, leaves its
 * listeners on the destination for good. Ending in a sink of the transfer's own
 * keeps the pipeline's listeners off the destination; the two added here are
 * removed when the sink is done.
 *
 * A destination emits the error of a failed write after the transfer has
 * settled with it, so each destination also keeps one listener of its own.
 */
function forwardTo(writable: Writable) {
  if (!guarded.has(writable)) {
    guarded.add(writable);
    writable.on("error", ignoreError);
  }
  const sink = new Writable({
    /** Pass a chunk on and report the destination's acknowledgement or error. */
    write(chunk, _encoding, callback) {
      if (writable.destroyed) {
        callback(writable.errored ?? prematureClose());
        return;
      }
      writable.write(chunk, callback);
    },
    /** Stop listening to the destination. */
    destroy(err, callback) {
      writable.off("error", onError);
      writable.off("close", onClose);
      callback(err);
    },
  });
  /** Fail the transfer with the destination's error. */
  function onError(err: Error) {
    sink.destroy(err);
  }
  /** Fail the transfer when the destination closes under it. */
  function onClose() {
    sink.destroy(prematureClose());
  }
  writable.on("error", onError);
  writable.on("close", onClose);
  return sink;
}

/** Pipe an accepted stream to its destination while tracking host-owned reader shutdown. */
function writeViaStream(streamReader, writable: Writable, name: string, writes: Set<OutputWrite>) {
  let ended = false;
  const readable = readableByteStreamFromReader(streamReader, { name });
  /** Forward byte chunks and record when the source reaches EOF. */
  async function* chunks() {
    for await (const chunk of readable) {
      yield chunk;
    }
    ended = true;
  }
  const write = {
    /** Dispose the host-owned reader once when shutdown starts. */
    close() {
      if (!ended) {
        ended = true;
        streamReader[Symbol.dispose]?.();
      }
    },
    finished: null as Promise<unknown>,
  };
  writes.add(write);
  write.finished = pipeline(Readable.from(chunks(), { objectMode: false }), forwardTo(writable))
    .then(() => ({ tag: "ok", val: undefined }))
    .catch((err) => ({ tag: "err", val: errorCode(err) }))
    .finally(() => writes.delete(write));
  return write.finished;
}

/**
 * Map a Node.js error to a WIT error-code enum value.
 * WIT: enum error-code { io, illegal-byte-sequence, pipe }
 * @param {Error} err
 * @returns {string}
 */
function errorCode(err) {
  if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_PREMATURE_CLOSE") {
    return "pipe";
  }
  if (err?.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
    return "illegal-byte-sequence";
  }
  return "io";
}

/** Adapt an independently supplied Node source to the Preview 3 stdin interface. */
export function createInput(source: () => Readable) {
  return {
    /**
     * Return a stream for reading from stdin, and a future to signal read results.
     *
     * WIT:
     * ```
     * read-via-stream: func() -> tuple<stream<u8>, future<result<_, error-code>>>;
     * ```
     *
     * @returns {[StreamReader, FutureReader]} A tuple of [stream, future].
     */
    readViaStream() {
      const readable = Readable.toWeb(source());
      const { tx: futureTx, rx: futureRx } = future();

      async function* stdinChunks() {
        try {
          for await (const chunk of readable.values({ preventCancel: true })) {
            yield chunk;
          }
          await futureTx.write({ tag: "ok", val: undefined });
        } catch (err) {
          await futureTx.write({ tag: "err", val: errorCode(err) });
          throw err;
        }
      }

      return [new StreamReader(stdinChunks()), futureRx];
    },
  };
}

export const stdin = createInput(() => process.stdin);
export const stdout = createOutput("stdout", () => process.stdout);
export const stderr = createOutput("stderr", () => process.stderr);
