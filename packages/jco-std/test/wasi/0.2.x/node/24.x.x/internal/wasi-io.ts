import { describe, expect, test } from "vitest";

import { blockingWriteAllAndFlush } from "../../../../../../src/wasi/0.2.x/node/24.x.x/internal/wasi-io.js";
import { patternBytes, recordingOutput } from "../helpers/wasi-io.js";

describe("blockingWriteAllAndFlush", () => {
  test.each([
    [0, []],
    [1, [1]],
    [4096, [4096]],
    [4097, [4096, 1]],
    [10_000, [4096, 4096, 1808]],
  ])("writes %i bytes as pieces of %j bytes", (length, sizes) => {
    const output = recordingOutput();
    const { writes } = output;
    const bytes = patternBytes(length);
    blockingWriteAllAndFlush(output, bytes);
    expect(writes.map((chunk) => chunk.byteLength)).toEqual(sizes);
    expect(Uint8Array.from(writes.flatMap((chunk) => [...chunk]))).toEqual(bytes);
  });

  test("reports each piece once it is flushed", () => {
    const flushed: number[] = [];
    blockingWriteAllAndFlush(recordingOutput(), new Uint8Array(10_000), (count) =>
      flushed.push(count),
    );
    expect(flushed).toEqual([4096, 4096, 1808]);
  });

  test("stops at the first write that fails", () => {
    let calls = 0;
    const output = {
      blockingWriteAndFlush() {
        calls++;
        if (calls === 2) {
          throw { tag: "closed" };
        }
      },
    };
    expect(() => blockingWriteAllAndFlush(output, new Uint8Array(10_000))).toThrow();
    expect(calls).toBe(2);
  });

  describe("on a stream with check-write", () => {
    /** Stream granting `permits` in turn from `check-write`, recording every call. */
    function batchingOutput(permits: bigint[], failWrite = false) {
      const calls: string[] = [];
      const output = {
        blockingWriteAndFlush(contents: Uint8Array) {
          calls.push(`blocking-write-and-flush ${contents.byteLength}`);
        },
        checkWrite() {
          const permit = permits.shift() ?? 0n;
          calls.push(`check-write ${permit}`);
          return permit;
        },
        write(contents: Uint8Array) {
          calls.push(`write ${contents.byteLength}`);
          if (failWrite) {
            throw { tag: "closed" };
          }
        },
        blockingFlush() {
          calls.push("blocking-flush");
        },
        subscribe() {
          calls.push("subscribe");
          return {
            block: () => calls.push("block"),
            [Symbol.dispose]: () => calls.push("pollable disposed"),
          };
        },
      };
      return { output, calls };
    }

    test("writes up to 4096 bytes with one blocking-write-and-flush", () => {
      const { output, calls } = batchingOutput([65_536n]);
      blockingWriteAllAndFlush(output, new Uint8Array(4096));
      expect(calls).toEqual(["blocking-write-and-flush 4096"]);
    });

    test("writes larger buffers in permitted pieces and flushes once", () => {
      const { output, calls } = batchingOutput([6000n, 0n, 0n, 65_536n]);
      const flushed: number[] = [];
      blockingWriteAllAndFlush(output, new Uint8Array(10_000), (count) => flushed.push(count));
      expect(flushed).toEqual([10_000]);
      expect(calls).toEqual([
        "check-write 6000",
        "write 6000",
        "check-write 0",
        "subscribe",
        "block",
        "check-write 0",
        "block",
        "check-write 65536",
        "write 4000",
        "blocking-flush",
        "pollable disposed",
      ]);
    });

    test("releases the pollable and skips the flush when a write fails", () => {
      const { output, calls } = batchingOutput([0n, 65_536n], true);
      expect(() => blockingWriteAllAndFlush(output, new Uint8Array(10_000))).toThrow();
      expect(calls).toEqual([
        "check-write 0",
        "subscribe",
        "block",
        "check-write 65536",
        "write 10000",
        "pollable disposed",
      ]);
    });
  });
});
