import { describe, expect, test } from "vitest";

import { AbortController } from "../../src/wintertc/abort.js";
import { TextDecoderStream, TextEncoderStream } from "../../src/wintertc/encoding-streams.js";
import {
  ByteLengthQueuingStrategy,
  CountQueuingStrategy,
  ReadableByteStreamController,
  ReadableStream,
  ReadableStreamBYOBReader,
  ReadableStreamDefaultController,
  ReadableStreamDefaultReader,
  TransformStream,
  TransformStreamDefaultController,
  WritableStream,
  WritableStreamDefaultController,
} from "../../src/wintertc/streams/index.js";
import type {
  Transformer,
  UnderlyingByteSource,
  UnderlyingDefaultSource,
  UnderlyingSink,
} from "../../src/wintertc/streams/index.js";

/**
 * Read every chunk from a stream.
 *
 * @param stream - The stream.
 * @returns The chunks.
 */
async function readAll<R>(stream: ReadableStream<R>): Promise<R[]> {
  const reader = stream.getReader();
  const chunks: R[] = [];
  for (;;) {
    const result = await reader.read();
    if (result.done) {
      return chunks;
    }
    chunks.push(result.value as R);
  }
}

/**
 * A byte stream that enqueues the given chunks on start, then closes.
 *
 * @param chunks - The chunks.
 * @returns The stream.
 */
function byteStreamOf(chunks: number[][]): ReadableStream<Uint8Array> {
  class Source implements UnderlyingByteSource {
    readonly type = "bytes";

    start(controller: ReadableByteStreamController): void {
      for (const chunk of chunks) {
        controller.enqueue(new Uint8Array(chunk));
      }
      controller.close();
    }
  }
  return new ReadableStream<Uint8Array>(new Source());
}

/** Collects written chunks. */
class CollectingSink<W> implements UnderlyingSink<W> {
  chunks: W[] = [];
  closed = false;
  abortReason: unknown = undefined;

  write(chunk: W): void {
    this.chunks.push(chunk);
  }

  close(): void {
    this.closed = true;
  }

  abort(reason?: unknown): void {
    this.abortReason = reason;
  }
}

describe("ReadableStream", () => {
  test("reads enqueued chunks then done", async () => {
    class Source implements UnderlyingDefaultSource<number> {
      start(controller: ReadableStreamDefaultController<number>): void {
        controller.enqueue(1);
        controller.enqueue(2);
        controller.close();
      }
    }
    expect(await readAll(new ReadableStream<number>(new Source()))).toEqual([1, 2]);
  });

  test("accepts object-literal sources", async () => {
    const stream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("a");
        controller.close();
      },
    });
    expect(await readAll(stream)).toEqual(["a"]);
  });

  test("pulls on demand and respects the high-water mark", async () => {
    let pulls = 0;
    const stream = new ReadableStream<number>(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(pulls);
          if (pulls === 5) {
            controller.close();
          }
        },
      },
      new CountQueuingStrategy({ highWaterMark: 2 }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(pulls).toBe(2);
    expect(await readAll(stream)).toEqual([1, 2, 3, 4, 5]);
  });

  test("desiredSize follows the queue", () => {
    let controller: ReadableStreamDefaultController<string> | undefined;
    new ReadableStream<string>(
      {
        start(c) {
          controller = c;
        },
      },
      { highWaterMark: 3 },
    );
    expect(controller?.desiredSize).toBe(3);
    controller?.enqueue("x");
    expect(controller?.desiredSize).toBe(2);
  });

  test("errors propagate to readers", async () => {
    const error = new Error("boom");
    const stream = new ReadableStream<number>({
      start(controller) {
        controller.error(error);
      },
    });
    const reader = stream.getReader();
    await expect(reader.read()).rejects.toBe(error);
    await expect(reader.closed).rejects.toBe(error);
  });

  test("cancel calls the source and resolves", async () => {
    let reason: unknown;
    const stream = new ReadableStream<number>({
      cancel(r) {
        reason = r;
      },
    });
    const error = new Error("stop");
    await stream.cancel(error);
    expect(reason).toBe(error);
  });

  test("locking and releasing", async () => {
    const stream = new ReadableStream<number>();
    const reader = stream.getReader();
    expect(stream.locked).toBe(true);
    expect(() => stream.getReader()).toThrow(TypeError);
    const pending = reader.read();
    reader.releaseLock();
    await expect(pending).rejects.toBeInstanceOf(TypeError);
    expect(stream.locked).toBe(false);
    expect(new ReadableStreamDefaultReader(stream)).toBeInstanceOf(ReadableStreamDefaultReader);
  });

  test("controllers can't be constructed directly", () => {
    expect(() => new ReadableStreamDefaultController<number>()).toThrow(TypeError);
    expect(() => new WritableStreamDefaultController()).toThrow(TypeError);
    expect(() => new TransformStreamDefaultController<number>()).toThrow(TypeError);
  });

  test("rejects invalid strategies and types", () => {
    expect(() => new ReadableStream<number>(undefined, { highWaterMark: -1 })).toThrow(RangeError);
    expect(() => new ReadableStream<number>({ type: "nope" as "bytes" })).toThrow(TypeError);
  });

  test("ReadableStream.from reads an array", async () => {
    expect(await readAll(ReadableStream.from(["x", "y"]))).toEqual(["x", "y"]);
  });

  test("ReadableStream.from reads sync iterables, awaiting promises", async () => {
    expect(await readAll(ReadableStream.from(new Set([1, 2])))).toEqual([1, 2]);
    expect(await readAll(ReadableStream.from([Promise.resolve("a"), "b"]))).toEqual(["a", "b"]);

    function* generate(): Generator<number> {
      yield 1;
      yield 2;
    }
    expect(await readAll(ReadableStream.from(generate()))).toEqual([1, 2]);
  });

  test("ReadableStream.from reads async iterables and other streams", async () => {
    async function* generate(): AsyncGenerator<string> {
      yield "x";
      yield "y";
    }
    expect(await readAll(ReadableStream.from(generate()))).toEqual(["x", "y"]);
    expect(await readAll(ReadableStream.from(ReadableStream.from([1, 2])))).toEqual([1, 2]);
  });

  test("ReadableStream.from rejects strings and non-iterables", () => {
    expect(() => ReadableStream.from("abc" as unknown as Iterable<string>)).toThrow(TypeError);
    expect(() => ReadableStream.from({} as unknown as Iterable<number>)).toThrow(TypeError);
  });

  test("cancelling a ReadableStream.from stream calls the iterator's return", async () => {
    let returned: unknown;
    const iterator: AsyncIterator<number> & AsyncIterable<number> = {
      next: () => Promise.resolve({ value: 1, done: false }),
      return: (value?: unknown) => {
        returned = value;
        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    await ReadableStream.from(iterator).cancel("why");
    expect(returned).toBe("why");
  });

  test("tee gives both branches every chunk", async () => {
    const [a, b] = ReadableStream.from([1, 2, 3]).tee();
    const [left, right] = await Promise.all([readAll(a), readAll(b)]);
    expect(left).toEqual([1, 2, 3]);
    expect(right).toEqual([1, 2, 3]);
  });

  test("cancelling both tee branches cancels the source with an array of both reasons", async () => {
    let reason: unknown;
    const stream = new ReadableStream<number>({
      cancel(r) {
        reason = r;
      },
    });
    const [a, b] = stream.tee();
    await Promise.all([a.cancel("one"), b.cancel(2)]);
    expect(reason).toEqual(["one", 2]);
  });

  test("tee of a default stream doesn't clone chunks", async () => {
    const chunk = { n: 1 };
    const [a, b] = ReadableStream.from([chunk]).tee();
    const [left, right] = await Promise.all([readAll(a), readAll(b)]);
    expect(left[0]).toBe(chunk);
    expect(right[0]).toBe(chunk);
  });

  test("reasons are any value, not wrapped in an Error", async () => {
    const errored = new ReadableStream<number>({
      start() {
        return Promise.reject("start failed");
      },
    });
    await expect(errored.getReader().read()).rejects.toBe("start failed");

    const pulled = new ReadableStream<number>({
      pull() {
        return Promise.reject(42);
      },
    });
    await expect(pulled.getReader().read()).rejects.toBe(42);

    const controllerErrored = new ReadableStream<number>({
      start(controller) {
        controller.error({ code: 7 });
      },
    });
    await expect(controllerErrored.getReader().closed).rejects.toEqual({ code: 7 });
  });

  test("a synchronous throw from start propagates as is", () => {
    expect(
      () =>
        new ReadableStream<number>({
          start() {
            throw "nope";
          },
        }),
    ).toThrow("nope");
  });

  test("underlying source callbacks are called with the source as this", async () => {
    const seen: unknown[] = [];
    const source: UnderlyingDefaultSource<number> = {
      start() {
        seen.push(this);
      },
      pull(controller) {
        seen.push(this);
        controller.close();
      },
      cancel() {
        seen.push(this);
      },
    };
    const stream = new ReadableStream<number>(source);
    await readAll(stream);
    expect(seen.length).toBe(2);
    expect(seen.every((value) => value === source)).toBe(true);
  });

  test("Symbol.toStringTag names the interfaces", () => {
    const stream = new ReadableStream<number>();
    expect(Object.prototype.toString.call(stream)).toBe("[object ReadableStream]");
    expect(Object.prototype.toString.call(stream.getReader())).toBe(
      "[object ReadableStreamDefaultReader]",
    );
    expect(Object.prototype.toString.call(new WritableStream())).toBe("[object WritableStream]");
    expect(Object.prototype.toString.call(new TransformStream())).toBe("[object TransformStream]");
    expect(Object.prototype.toString.call(new CountQueuingStrategy({ highWaterMark: 1 }))).toBe(
      "[object CountQueuingStrategy]",
    );
  });
});

describe("ReadableStream async iteration", () => {
  test("for await reads every chunk and releases the lock", async () => {
    const stream = ReadableStream.from([1, 2, 3]);
    const chunks: number[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([1, 2, 3]);
    expect(stream.locked).toBe(false);
  });

  test("values() locks the stream and its iterator inherits AsyncIteratorPrototype", () => {
    const stream = new ReadableStream<number>();
    const iterator = stream.values();
    expect(stream.locked).toBe(true);
    expect(() => stream.values()).toThrow(TypeError);
    const asyncIteratorPrototype: unknown = Object.getPrototypeOf(
      Object.getPrototypeOf(async function* () {}).prototype,
    );
    expect(Object.getPrototypeOf(Object.getPrototypeOf(iterator))).toBe(asyncIteratorPrototype);
    expect(iterator[Symbol.asyncIterator]()).toBe(iterator);
  });

  test("breaking out of the loop cancels the stream", async () => {
    let cancelReason: unknown = "not called";
    const stream = new ReadableStream<number>({
      pull(controller) {
        controller.enqueue(1);
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    for await (const chunk of stream) {
      expect(chunk).toBe(1);
      break;
    }
    expect(cancelReason).toBeUndefined();
    expect(stream.locked).toBe(false);
  });

  test("preventCancel leaves the stream readable after return()", async () => {
    const stream = ReadableStream.from([1, 2, 3]);
    const iterator = stream.values({ preventCancel: true });
    expect(await iterator.next()).toEqual({ value: 1, done: false });
    expect(await iterator.return("stop")).toEqual({ value: "stop", done: true });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    expect(await readAll(stream)).toEqual([2, 3]);
  });

  test("next() rejects with the stream's error", async () => {
    const stream = new ReadableStream<number>({
      start(controller) {
        controller.error("bad");
      },
    });
    const iterator = stream[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBe("bad");
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });
});

describe("readable byte streams", () => {
  test("default reader reads enqueued bytes", async () => {
    const chunks = await readAll(byteStreamOf([[1, 2], [3]]));
    expect(chunks.map((chunk) => Array.from(chunk))).toEqual([[1, 2], [3]]);
  });

  test("BYOB reader fills a view from queued bytes", async () => {
    const reader = byteStreamOf([[1, 2, 3, 4, 5]]).getReader({ mode: "byob" });
    expect(reader).toBeInstanceOf(ReadableStreamBYOBReader);
    const first = await reader.read(new Uint8Array(3));
    expect(first.done).toBe(false);
    expect(Array.from(first.value as Uint8Array)).toEqual([1, 2, 3]);
    const second = await reader.read(new Uint8Array(3));
    expect(Array.from(second.value as Uint8Array)).toEqual([4, 5]);
    const third = await reader.read(new Uint8Array(3));
    expect(third.done).toBe(true);
    expect((third.value as Uint8Array).byteLength).toBe(0);
  });

  test("BYOB read respects element size and min", async () => {
    const reader = byteStreamOf([[1, 0], [2, 0, 3], [0]]).getReader({ mode: "byob" });
    const result = await reader.read(new Uint16Array(3), { min: 3 });
    expect(result.value).toBeInstanceOf(Uint16Array);
    expect(Array.from(result.value as Uint16Array)).toEqual([1, 2, 3]);
  });

  test("byobRequest.respond fills the reader's view", async () => {
    class Source implements UnderlyingByteSource {
      readonly type = "bytes";

      pull(controller: ReadableByteStreamController): void {
        const request = controller.byobRequest;
        if (request === null) {
          throw new Error("expected a BYOB request");
        }
        const view = request.view as Uint8Array;
        view[0] = 42;
        view[1] = 43;
        request.respond(2);
      }
    }
    const reader = new ReadableStream<Uint8Array>(new Source()).getReader({ mode: "byob" });
    const result = await reader.read(new Uint8Array(8));
    expect(Array.from(result.value as Uint8Array)).toEqual([42, 43]);
  });

  test("autoAllocateChunkSize gives default reads a BYOB request", async () => {
    let size = 0;
    class Source implements UnderlyingByteSource {
      readonly type = "bytes";
      autoAllocateChunkSize = 16;

      pull(controller: ReadableByteStreamController): void {
        const request = controller.byobRequest;
        size = request === null ? -1 : (request.view as Uint8Array).byteLength;
        (request?.view as Uint8Array)[0] = 7;
        request?.respond(1);
      }
    }
    const reader = new ReadableStream<Uint8Array>(new Source()).getReader();
    const result = await reader.read();
    expect(size).toBe(16);
    expect(Array.from(result.value as Uint8Array)).toEqual([7]);
  });

  test("enqueue transfers the chunk's buffer", async () => {
    const chunk = new Uint8Array([1, 2, 3]);
    const reader = new ReadableStream<Uint8Array>({
      type: "bytes",
      start(controller) {
        controller.enqueue(chunk);
      },
    }).getReader();
    // TransferArrayBuffer detaches the enqueued buffer; the chunk read gets a new one.
    expect(chunk.buffer.detached).toBe(true);
    expect(chunk.byteLength).toBe(0);
    const result = await reader.read();
    expect(Array.from(result.value as Uint8Array)).toEqual([1, 2, 3]);
    expect((result.value as Uint8Array).buffer.detached).toBe(false);
  });

  test("tee of a byte stream yields independent copies", async () => {
    const [a, b] = byteStreamOf([[1, 2], [3]]).tee();
    const readerA = a.getReader({ mode: "byob" });
    const first = await readerA.read(new Uint8Array(4));
    expect(Array.from(first.value as Uint8Array)).toEqual([1, 2, 3]);
    const chunksB = await readAll(b);
    expect(chunksB.map((chunk) => Array.from(chunk))).toEqual([[1, 2, 3]]);
  });

  test("BYOB readers need a byte stream", () => {
    expect(() => new ReadableStream<Uint8Array>().getReader({ mode: "byob" })).toThrow(TypeError);
  });
});

describe("WritableStream", () => {
  test("writes chunks in order and closes", async () => {
    const sink = new CollectingSink<string>();
    const writer = new WritableStream<string>(sink).getWriter();
    await writer.write("a");
    await writer.write("b");
    await writer.close();
    expect(sink.chunks).toEqual(["a", "b"]);
    expect(sink.closed).toBe(true);
    await writer.closed;
  });

  test("backpressure: ready waits for the sink", async () => {
    let finishWrite: () => void = () => {};
    const stream = new WritableStream<number>(
      {
        write() {
          return new Promise<void>((resolve) => {
            finishWrite = resolve;
          });
        },
      },
      new CountQueuingStrategy({ highWaterMark: 1 }),
    );
    const writer = stream.getWriter();
    await writer.ready;
    expect(writer.desiredSize).toBe(1);
    const written = writer.write(1);
    expect(writer.desiredSize).toBe(0);
    let ready = false;
    writer.ready.then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    finishWrite();
    await written;
    await writer.ready;
    expect(writer.desiredSize).toBe(1);
  });

  test("abort reaches the sink and the controller's signal", async () => {
    let signalAborted = false;
    const sink = new CollectingSink<number>();
    const stream = new WritableStream<number>({
      start(controller) {
        controller.signal.addEventListener("abort", () => {
          signalAborted = true;
        });
      },
      abort(reason) {
        sink.abort(reason);
      },
    });
    const error = new Error("abort!");
    await stream.abort(error);
    expect(sink.abortReason).toBe(error);
    expect(signalAborted).toBe(true);
  });

  test("a failing write errors the stream", async () => {
    const error = new Error("write failed");
    const writer = new WritableStream<number>({
      write() {
        throw error;
      },
    }).getWriter();
    await expect(writer.write(1)).rejects.toBe(error);
    await expect(writer.closed).rejects.toBe(error);
  });

  test("built-in strategies share one size function per class", () => {
    const first = new ByteLengthQueuingStrategy({ highWaterMark: 1 });
    const second = new ByteLengthQueuingStrategy({ highWaterMark: 2 });
    expect(first.size).toBe(second.size);
    expect(first.size.name).toBe("size");
    expect(first.size(new Uint8Array(3))).toBe(3);
    expect(new CountQueuingStrategy({ highWaterMark: 1 }).size).toBe(
      new CountQueuingStrategy({ highWaterMark: 5 }).size,
    );
    expect(Object.getOwnPropertyDescriptor(CountQueuingStrategy.prototype, "size")?.get).toBeTypeOf(
      "function",
    );
    expect(
      Object.getOwnPropertyDescriptor(ByteLengthQueuingStrategy.prototype, "highWaterMark")?.get,
    ).toBeTypeOf("function");
  });

  test("abort reasons are passed through unchanged", async () => {
    const sink = new CollectingSink<number>();
    await new WritableStream<number>(sink).abort("plain string");
    expect(sink.abortReason).toBe("plain string");
  });

  test("ByteLengthQueuingStrategy counts bytes", () => {
    const writer = new WritableStream<ArrayBufferView>(
      { write: () => new Promise<void>(() => {}) },
      new ByteLengthQueuingStrategy({ highWaterMark: 10 }),
    ).getWriter();
    writer.write(new Uint8Array(4));
    writer.write(new Uint8Array(4));
    expect(writer.desiredSize).toBe(2);
  });
});

describe("TransformStream", () => {
  test("identity transform passes chunks through", async () => {
    const transform = new TransformStream<number, number>();
    const writer = transform.writable.getWriter();
    writer.write(1);
    writer.write(2);
    writer.close();
    expect(await readAll(transform.readable)).toEqual([1, 2]);
  });

  test("transform and flush", async () => {
    class Upper implements Transformer<string, string> {
      transform(chunk: string, controller: TransformStreamDefaultController<string>): void {
        controller.enqueue(chunk.toUpperCase());
      }

      flush(controller: TransformStreamDefaultController<string>): void {
        controller.enqueue("!");
      }
    }
    const output = ReadableStream.from(["a", "b"]).pipeThrough(
      new TransformStream<string, string>(new Upper()),
    );
    expect(await readAll(output)).toEqual(["A", "B", "!"]);
  });

  test("terminate closes the readable side and errors the writable side", async () => {
    const transform = new TransformStream<number, number>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        controller.terminate();
      },
    });
    const writer = transform.writable.getWriter();
    writer.write(1);
    expect(await readAll(transform.readable)).toEqual([1]);
    await expect(writer.closed).rejects.toBeInstanceOf(TypeError);
  });

  test("rejects readableType/writableType", () => {
    expect(
      () => new TransformStream<number, number>({ readableType: "bytes" as unknown as undefined }),
    ).toThrow(RangeError);
  });
});

describe("pipeTo", () => {
  test("pipes every chunk and closes the destination", async () => {
    const sink = new CollectingSink<number>();
    await ReadableStream.from([1, 2, 3]).pipeTo(new WritableStream<number>(sink));
    expect(sink.chunks).toEqual([1, 2, 3]);
    expect(sink.closed).toBe(true);
  });

  test("preventClose leaves the destination open", async () => {
    const sink = new CollectingSink<number>();
    const dest = new WritableStream<number>(sink);
    await ReadableStream.from([1]).pipeTo(dest, { preventClose: true });
    expect(sink.closed).toBe(false);
    expect(dest.locked).toBe(false);
  });

  test("a source error aborts the destination", async () => {
    const error = new Error("source failed");
    const sink = new CollectingSink<number>();
    const source = new ReadableStream<number>({
      start(controller) {
        controller.error(error);
      },
    });
    await expect(source.pipeTo(new WritableStream<number>(sink))).rejects.toBe(error);
    expect(sink.abortReason).toBe(error);
  });

  test("a destination error cancels the source", async () => {
    const error = new Error("sink failed");
    let cancelReason: unknown;
    const source = new ReadableStream<number>({
      pull(controller) {
        controller.enqueue(1);
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const dest = new WritableStream<number>({
      write() {
        throw error;
      },
    });
    await expect(source.pipeTo(dest)).rejects.toBe(error);
    expect(cancelReason).toBe(error);
  });

  test("an AbortSignal stops the pipe", async () => {
    const controller = new AbortController();
    const sink = new CollectingSink<number>();
    let cancelReason: unknown;
    const source = new ReadableStream<number>({
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const piped = source.pipeTo(new WritableStream<number>(sink), { signal: controller.signal });
    const reason = new Error("stop");
    controller.abort(reason);
    await expect(piped).rejects.toBe(reason);
    expect(cancelReason).toBe(reason);
    expect(sink.abortReason).toBe(reason);
  });

  test("an already-aborted signal rejects immediately", async () => {
    const controller = new AbortController();
    controller.abort();
    const piped = ReadableStream.from([1]).pipeTo(new WritableStream<number>(), {
      signal: controller.signal,
      preventCancel: true,
      preventAbort: true,
    });
    await expect(piped).rejects.toMatchObject({ name: "AbortError" });
  });

  test("pipeTo rejects locked streams", async () => {
    const source = ReadableStream.from([1]);
    source.getReader();
    await expect(source.pipeTo(new WritableStream<number>())).rejects.toBeInstanceOf(TypeError);
  });
});

describe("encoding streams", () => {
  test("TextEncoderStream encodes, joining surrogate pairs split across chunks", async () => {
    const stream = new TextEncoderStream();
    const writer = stream.writable.getWriter();
    writer.write("a\uD83D");
    writer.write("\uDE00");
    writer.write("\uD800");
    writer.close();
    const bytes = (await readAll(stream.readable)).flatMap((chunk) => Array.from(chunk));
    expect(bytes).toEqual([0x61, 0xf0, 0x9f, 0x98, 0x80, 0xef, 0xbf, 0xbd]);
    expect(stream.encoding).toBe("utf-8");
  });

  test("TextDecoderStream decodes across chunk boundaries", async () => {
    const stream = new TextDecoderStream();
    const writer = stream.writable.getWriter();
    writer.write(new Uint8Array([0x68, 0xc3]));
    writer.write(new Uint8Array([0xa9]));
    writer.close();
    expect((await readAll(stream.readable)).join("")).toBe("hé");
  });

  test("TextDecoderStream with fatal errors on bad input", async () => {
    const stream = new TextDecoderStream("utf-8", { fatal: true });
    expect(stream.fatal).toBe(true);
    const writer = stream.writable.getWriter();
    writer.write(new Uint8Array([0xff])).catch(() => {});
    await expect(stream.readable.getReader().read()).rejects.toBeInstanceOf(TypeError);
  });
});
