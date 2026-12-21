/** Pure-JS zlib host for JS engines that lack `node:zlib` and `node:worker_threads`.
 *
 * Supports the one-shot `deflate`, `inflate`, `gzip`, `gunzip`, `deflateraw`, and
 * `inflateraw` algorithms with `pako`. Streaming, `unzip`, Brotli, Zstandard, and
 * `crc32` are not supported. */
import * as pako from "pako";
import { hostCall, nativeOptions } from "./zlib/host-utils.js";
import type {
  Algorithm,
  HostOptions,
  Output,
  ZlibProvider,
  Engine as EngineType,
} from "./zlib/types.js";

const PAKO_METHODS: Partial<Record<Algorithm, (data: Uint8Array) => Uint8Array>> = {
  deflate: (data) => pako.deflate(data),
  inflate: (data) => pako.inflate(data),
  gzip: (data) => pako.gzip(data),
  gunzip: (data) => pako.ungzip(data),
  deflateraw: (data) => pako.deflateRaw(data),
  inflateraw: (data) => pako.inflateRaw(data),
};

function unsupported(detail: string): never {
  throw {
    name: "Error",
    message: `${detail} is not supported by the portable (pako-backed) zlib host`,
    code: "ERR_JCO_ZLIB_HOST_UNSUPPORTED",
  };
}

export const open: ZlibProvider["open"] = (algorithm) => unsupported(`${algorithm} streaming`);

export const compress: ZlibProvider["compress"] = (algorithm, data, options) =>
  hostCall((): Output => {
    const method = PAKO_METHODS[algorithm];
    if (!method) {
      unsupported(algorithm);
    }
    void nativeOptions(options as HostOptions);
    const result = method(data);
    return { data: result, bytesWritten: data.length };
  });

export const crc32: ZlibProvider["crc32"] = () => unsupported("crc32");

export class Engine implements EngineType {
  constructor() {
    unsupported("streaming");
  }

  write(): never {
    return unsupported("streaming");
  }

  finish(): never {
    return unsupported("streaming");
  }

  flush(): never {
    return unsupported("streaming");
  }

  params(): never {
    return unsupported("streaming");
  }

  reset(): void {
    unsupported("streaming");
  }

  close(): void {
    unsupported("streaming");
  }
}

const host: ZlibProvider = { open, compress, crc32 };

export default host;
