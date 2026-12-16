/**
 * The spec's ReadableStreamPipeTo (Streams § 4.9.x), shared by `pipeTo()` and `pipeThrough()`.
 */
import type { AbortSignal } from "../abort.js";
import { StreamPromise, markHandled, resolvedVoid } from "./internal.js";
import type { ReadableStream } from "./readable.js";
import {
  CallbackReadRequest,
  acquireReadableStreamDefaultReader,
  readableStreamCancel,
  readableStreamDefaultReaderRead,
  readableStreamDefaultReaderRelease,
} from "./readable.js";
import type { WritableStream } from "./writable.js";
import {
  acquireWritableStreamDefaultWriter,
  writableStreamAbort,
  writableStreamCloseQueuedOrInFlight,
  writableStreamDefaultWriterCloseWithErrorPropagation,
  writableStreamDefaultWriterRelease,
  writableStreamDefaultWriterWrite,
} from "./writable.js";

/**
 * Pipe `source` into `dest`.
 *
 * @param source - The readable stream.
 * @param dest - The writable stream.
 * @param preventClose - Don't close `dest` when `source` closes.
 * @param preventAbort - Don't abort `dest` when `source` errors.
 * @param preventCancel - Don't cancel `source` when `dest` errors.
 * @param signal - Aborts the pipe.
 * @returns A promise that settles when piping ends.
 */
export function readableStreamPipeTo<T>(
  source: ReadableStream<T>,
  dest: WritableStream<T>,
  preventClose: boolean,
  preventAbort: boolean,
  preventCancel: boolean,
  signal: AbortSignal | undefined,
): Promise<void> {
  const reader = acquireReadableStreamDefaultReader(source);
  const writer = acquireWritableStreamDefaultWriter(dest);
  source._disturbed = true;
  let shuttingDown = false;
  let currentWrite: Promise<void> = resolvedVoid();
  const promise = new StreamPromise<void>();
  let abortAlgorithm: (() => void) | undefined = undefined;

  // Resolves when every write started so far has settled, including writes started meanwhile.
  const waitForWritesToFinish = (): Promise<void> => {
    const oldCurrentWrite = currentWrite;
    return oldCurrentWrite.then((): Promise<void> | void =>
      oldCurrentWrite !== currentWrite ? waitForWritesToFinish() : undefined,
    );
  };

  const finalize = (isError: boolean, error: unknown): void => {
    writableStreamDefaultWriterRelease(writer);
    readableStreamDefaultReaderRelease(reader);
    if (signal !== undefined && abortAlgorithm !== undefined) {
      signal._removeAlgorithm(abortAlgorithm);
    }
    if (isError) {
      promise.reject(error);
    } else {
      promise.resolve(undefined);
    }
  };

  const shutdownWithAction = (
    action: () => Promise<void>,
    originalIsError: boolean,
    originalError: unknown,
  ): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    const doTheRest = (): void => {
      action().then(
        (): void => finalize(originalIsError, originalError),
        (newError: unknown): void => finalize(true, newError),
      );
    };
    if (dest._state === "writable" && !writableStreamCloseQueuedOrInFlight(dest)) {
      waitForWritesToFinish().then(doTheRest);
    } else {
      doTheRest();
    }
  };

  const shutdown = (isError: boolean, error: unknown): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (dest._state === "writable" && !writableStreamCloseQueuedOrInFlight(dest)) {
      waitForWritesToFinish().then((): void => finalize(isError, error));
    } else {
      finalize(isError, error);
    }
  };

  if (signal !== undefined) {
    abortAlgorithm = (): void => {
      const error = signal.reason;
      const actions: Array<() => Promise<void>> = [];
      if (!preventAbort) {
        actions.push(
          (): Promise<void> =>
            dest._state === "writable" ? writableStreamAbort(dest, error) : resolvedVoid(),
        );
      }
      if (!preventCancel) {
        actions.push(
          (): Promise<void> =>
            source._state === "readable" ? readableStreamCancel(source, error) : resolvedVoid(),
        );
      }
      shutdownWithAction(
        (): Promise<void> =>
          Promise.all(actions.map((action: () => Promise<void>): Promise<void> => action())).then(
            (): void => undefined,
          ),
        true,
        error,
      );
    };
    if (signal.aborted) {
      abortAlgorithm();
      return promise.promise;
    }
    signal._addAlgorithm(abortAlgorithm);
  }

  // One step of the loop: wait for `dest` to be ready, then move one chunk. Resolves with true
  // when the loop should stop.
  const pipeStep = (): Promise<boolean> => {
    if (shuttingDown) {
      return Promise.resolve(true);
    }
    return writer._readyPromise.promise.then((): Promise<boolean> => {
      const step = new StreamPromise<boolean>();
      readableStreamDefaultReaderRead(
        reader,
        new CallbackReadRequest<T>(
          (chunk: T): void => {
            // The write starts in a later microtask, so enqueue() never runs the sink synchronously.
            currentWrite = resolvedVoid()
              .then((): Promise<void> => writableStreamDefaultWriterWrite(writer, chunk))
              .then(undefined, (): void => undefined);
            step.resolve(false);
          },
          (): void => step.resolve(true),
          (e: unknown): void => step.reject(e),
        ),
      );
      return step.promise;
    });
  };

  const pipeLoop = (): Promise<void> => {
    return pipeStep().then((done: boolean): Promise<void> | void =>
      done ? undefined : pipeLoop(),
    );
  };

  // Errors must be propagated forward.
  const sourceErrored = (storedError: unknown): void => {
    if (!preventAbort) {
      shutdownWithAction(
        (): Promise<void> => writableStreamAbort(dest, storedError),
        true,
        storedError,
      );
    } else {
      shutdown(true, storedError);
    }
  };
  if (source._state === "errored") {
    sourceErrored(source._storedError);
  } else {
    reader._closedPromise.promise.then(undefined, sourceErrored);
  }

  // Errors must be propagated backward.
  const destErrored = (storedError: unknown): void => {
    if (!preventCancel) {
      shutdownWithAction(
        (): Promise<void> => readableStreamCancel(source, storedError),
        true,
        storedError,
      );
    } else {
      shutdown(true, storedError);
    }
  };
  if (dest._state === "errored") {
    destErrored(dest._storedError);
  } else {
    writer._closedPromise.promise.then(undefined, destErrored);
  }

  // Closing must be propagated forward.
  const sourceClosed = (): void => {
    if (!preventClose) {
      shutdownWithAction(
        (): Promise<void> => writableStreamDefaultWriterCloseWithErrorPropagation(writer),
        false,
        undefined,
      );
    } else {
      shutdown(false, undefined);
    }
  };
  if (source._state === "closed") {
    sourceClosed();
  } else {
    reader._closedPromise.promise.then(sourceClosed, (): void => undefined);
  }

  // Closing must be propagated backward.
  if (writableStreamCloseQueuedOrInFlight(dest) || dest._state === "closed") {
    const destClosed = new TypeError(
      "The destination writable stream closed before all data could be piped to it",
    );
    if (!preventCancel) {
      shutdownWithAction(
        (): Promise<void> => readableStreamCancel(source, destClosed),
        true,
        destClosed,
      );
    } else {
      shutdown(true, destClosed);
    }
  }

  markHandled(pipeLoop());
  return promise.promise;
}
