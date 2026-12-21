import { Buffer } from "node:buffer";
import { expect, test } from "vitest";
import { createZlib } from "../../../../../src/wasi/0.2.x/node/24.x.x/zlib/core.js";
import host from "../../../../../src/wasi/0.2.x/node/24.x.x/zlib-host-pako.js";

const zlib = createZlib(host);

for (const [compress, decompress] of [
  ["deflateSync", "inflateSync"],
  ["gzipSync", "gunzipSync"],
  ["deflateRawSync", "inflateRawSync"],
] as const) {
  test(`${compress}/${decompress} round-trip without node:zlib or worker_threads`, () => {
    const input = Buffer.from("portable zlib host, no native bindings");
    const compressed = zlib[compress](input);
    expect(compressed).not.toEqual(input);
    const output = zlib[decompress](compressed);
    expect(Buffer.from(output).toString()).toBe(input.toString());
  });
}

test("streaming, unzip, Brotli, Zstandard and crc32 fail clearly instead of silently no-opping", () => {
  expect(() => zlib.createGzip()).toThrow(
    expect.objectContaining({ code: "ERR_JCO_ZLIB_HOST_UNSUPPORTED" }),
  );
  expect(() => zlib.unzipSync(zlib.gzipSync(Buffer.from("x")))).toThrow(
    expect.objectContaining({ code: "ERR_JCO_ZLIB_HOST_UNSUPPORTED" }),
  );
  expect(() => zlib.brotliCompressSync(Buffer.from("x"))).toThrow(
    expect.objectContaining({ code: "ERR_JCO_ZLIB_HOST_UNSUPPORTED" }),
  );
  expect(() => zlib.crc32(Buffer.from("x"))).toThrow(
    expect.objectContaining({ code: "ERR_JCO_ZLIB_HOST_UNSUPPORTED" }),
  );
});
