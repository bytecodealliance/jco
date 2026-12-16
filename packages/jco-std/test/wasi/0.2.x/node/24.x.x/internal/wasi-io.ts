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
