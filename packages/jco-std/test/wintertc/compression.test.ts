// Needs the components built: `node scripts/build-wintertc-components.mjs`.
import { describe, expect, test } from "vitest";

import { CompressionStream, DecompressionStream } from "../../src/wintertc/compression.js";
import type { CompressionFormat } from "../../src/wintertc/compression.js";
import type { ReadableStream, WritableStream } from "../../src/wintertc/streams/index.js";
import type { BufferSource } from "../../src/wintertc/subtle-crypto.js";
import { TextDecoder, TextEncoder } from "../../src/wintertc/encoding.js";
import { nodeZlib } from "./component/peer-client.js";

/**
 * Write `chunks` to a transform stream and collect everything it outputs.
 *
 * @param stream - A compression or decompression stream.
 * @param chunks - Input chunks.
 * @returns The concatenated output.
 */
async function run(
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> },
  chunks: BufferSource[],
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  const writing = (async () => {
    for (const chunk of chunks) {
      await writer.write(chunk);
    }
    await writer.close();
  })();
  // A failure surfaces through the reader; don't also report it as unhandled.
  writing.catch(() => {});
  const reader = stream.readable.getReader();
  const parts: number[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    for (const byte of value) {
      parts.push(byte);
    }
  }
  await writing;
  return new Uint8Array(parts);
}

/**
 * Input that compresses well but isn't trivial.
 *
 * @returns About 100 KB of text.
 */
function sample(): Uint8Array {
  let text = "";
  for (let i = 0; i < 5000; i++) {
    text += `line ${i} ${i % 7 === 0 ? "seven" : "other"}\n`;
  }
  return new TextEncoder().encode(text);
}

/** Node's zlib, run in the driver's Node peer (`component/peer.ts`). */
const NODE: Record<
  CompressionFormat,
  {
    compress: (b: Uint8Array) => Promise<Uint8Array>;
    decompress: (b: Uint8Array) => Promise<Uint8Array>;
  }
> = {
  deflate: {
    compress: (b) => nodeZlib("deflateSync", b),
    decompress: (b) => nodeZlib("inflateSync", b),
  },
  "deflate-raw": {
    compress: (b) => nodeZlib("deflateRawSync", b),
    decompress: (b) => nodeZlib("inflateRawSync", b),
  },
  gzip: {
    compress: (b) => nodeZlib("gzipSync", b),
    decompress: (b) => nodeZlib("gunzipSync", b),
  },
};

describe.each(["deflate", "deflate-raw", "gzip"] as const)("%s", (format) => {
  test("compresses to something zlib decompresses", async () => {
    const input = sample();
    const compressed = await run(new CompressionStream(format), [
      input.subarray(0, 1000),
      input.subarray(1000),
    ]);
    expect(compressed.length).toBeLessThan(input.length / 4);
    expect(await NODE[format].decompress(compressed)).toEqual(input);
  });

  test("decompresses zlib's output, split into small chunks", async () => {
    const input = sample();
    const compressed = await NODE[format].compress(input);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < compressed.length; i += 7) {
      chunks.push(compressed.subarray(i, i + 7));
    }
    expect(await run(new DecompressionStream(format), chunks)).toEqual(input);
  });

  test("round-trips empty input", async () => {
    const compressed = await run(new CompressionStream(format), []);
    expect(await run(new DecompressionStream(format), [compressed])).toEqual(new Uint8Array(0));
  });

  test("rejects truncated input", async () => {
    const compressed = await NODE[format].compress(sample());
    await expect(
      run(new DecompressionStream(format), [compressed.subarray(0, compressed.length - 3)]),
    ).rejects.toThrow(TypeError);
  });

  test("rejects data after the end of the stream", async () => {
    const compressed = await NODE[format].compress(sample());
    await expect(
      run(new DecompressionStream(format), [compressed, new Uint8Array([1, 2, 3])]),
    ).rejects.toThrow(TypeError);
  });

  test("rejects corrupt input", async () => {
    await expect(
      run(new DecompressionStream(format), [
        new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      ]),
    ).rejects.toThrow(TypeError);
  });
});

describe("gzip details", () => {
  test("accepts optional header fields and checks the CRC", async () => {
    // A member with FNAME ("a.txt") and FCOMMENT ("hi").
    const body = await nodeZlib("deflateRawSync", new TextEncoder().encode("hello"));
    const header = [
      0x1f,
      0x8b,
      8,
      0x18,
      0,
      0,
      0,
      0,
      0,
      3,
      ...new TextEncoder().encode("a.txt"),
      0,
      0x68,
      0x69,
      0,
    ];
    const reference = await nodeZlib("gzipSync", new TextEncoder().encode("hello"));
    const trailer = [...reference.subarray(reference.length - 8)];
    const member = new Uint8Array([...header, ...body, ...trailer]);
    expect(new TextDecoder().decode(await run(new DecompressionStream("gzip"), [member]))).toBe(
      "hello",
    );

    const corrupted = member.slice();
    corrupted[corrupted.length - 8] ^= 1;
    await expect(run(new DecompressionStream("gzip"), [corrupted])).rejects.toThrow(TypeError);
  });
});

describe("arguments", () => {
  test("unsupported formats throw a TypeError", () => {
    expect(() => new CompressionStream("brotli" as CompressionFormat)).toThrow(TypeError);
    expect(() => new DecompressionStream("zip" as CompressionFormat)).toThrow(TypeError);
  });

  test("chunks that aren't BufferSources error the stream", async () => {
    const stream = new CompressionStream("gzip");
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const read = reader.read();
    const write = writer.write("text" as unknown as BufferSource);
    await expect(write).rejects.toThrow(TypeError);
    await expect(read).rejects.toThrow(TypeError);
  });

  test("accepts ArrayBuffers and other views", async () => {
    const bytes = new TextEncoder().encode("abc");
    const compressed = await run(new CompressionStream("deflate"), [bytes]);
    const out = await run(new DecompressionStream("deflate"), [new DataView(compressed.buffer)]);
    expect(new TextDecoder().decode(out)).toBe("abc");
    const fromBuffer = await run(new DecompressionStream("deflate"), [
      compressed.buffer as ArrayBuffer,
    ]);
    expect(new TextDecoder().decode(fromBuffer)).toBe("abc");
  });

  test("Symbol.toStringTag names the interfaces", () => {
    expect(Object.prototype.toString.call(new CompressionStream("gzip"))).toBe(
      "[object CompressionStream]",
    );
    expect(Object.prototype.toString.call(new DecompressionStream("gzip"))).toBe(
      "[object DecompressionStream]",
    );
  });
});

describe("format conversion", () => {
  test("the format is converted to a string first, as WebIDL does for enums", () => {
    const format = { toString: (): string => "gzip" } as unknown as CompressionFormat;
    expect(() => new CompressionStream(format)).not.toThrow();
    expect(() => new DecompressionStream(format)).not.toThrow();
  });
});
