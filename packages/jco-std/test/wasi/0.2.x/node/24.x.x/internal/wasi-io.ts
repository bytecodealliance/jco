import { describe, expect, test } from "vitest";

import {
  blockingWriteAllAndFlush,
  MAX_BLOCKING_WRITE_BYTES,
} from "../../../../../../src/wasi/0.2.x/node/24.x.x/internal/wasi-io.js";

/** Output stream that records each blocking write and rejects writes over the WASI limit. */
function recordingOutput(): {
  output: { blockingWriteAndFlush(contents: Uint8Array): void };
  writes: Uint8Array[];
} {
  const writes: Uint8Array[] = [];
  return {
    writes,
    output: {
      blockingWriteAndFlush(contents) {
        expect(contents.byteLength).toBeLessThanOrEqual(MAX_BLOCKING_WRITE_BYTES);
        writes.push(contents.slice());
      },
    },
  };
}

describe("blockingWriteAllAndFlush", () => {
  test.each([
    [0, []],
    [1, [1]],
    [4096, [4096]],
    [4097, [4096, 1]],
    [10_000, [4096, 4096, 1808]],
  ])("writes %i bytes as pieces of %j bytes", (length, sizes) => {
    const { output, writes } = recordingOutput();
    const bytes = Uint8Array.from({ length }, (_, index) => index % 251);
    blockingWriteAllAndFlush(output, bytes);
    expect(writes.map((chunk) => chunk.byteLength)).toEqual(sizes);
    expect(Uint8Array.from(writes.flatMap((chunk) => [...chunk]))).toEqual(bytes);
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
});
