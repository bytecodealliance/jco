import { createRequire } from "node:module";
import { expect, test } from "vitest";
import { createCommand } from "@bytecodealliance/jco-std/wasi/0.3.x/node/24.x.x/command";
import { createCommand as node26Command } from "@bytecodealliance/jco-std/wasi/0.3.x/node/26.x.x/command";
import { createRandomCrypto } from "@bytecodealliance/jco-std/wasi/0.3.x/node/24.x.x/crypto/random";

const resolve = createRequire(import.meta.url).resolve;

test.concurrent.each(["24.x.x/http", "24.x.x/path", "26.x.x/ffi", "26.x.x/vfs"])(
  "P3 shares the P2 implementation of %s",
  (path) => {
    expect(resolve(`@bytecodealliance/jco-std/wasi/0.3.x/node/${path}`)).toBe(
      resolve(`@bytecodealliance/jco-std/wasi/0.2.x/node/${path}`),
    );
  },
);

test.concurrent.each([
  "24.x.x/ffi",
  "24.x.x/net",
  "24.x.x/http/impl/wasi-sockets",
  "26.x.x/vfs/impl/wasi-filesystem",
])("P3 excludes unsupported entry point %s", (path) => {
  expect(() => resolve(`@bytecodealliance/jco-std/wasi/0.3.x/node/${path}`)).toThrowError(
    expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
  );
});

test.concurrent("both Node command adapters await main and propagate failures", async () => {
  expect(node26Command).toBe(createCommand);
  const error = new Error("main failed");
  await expect(
    createCommand(() => {
      throw error;
    }).run(),
  ).rejects.toBe(error);
  await expect(
    createCommand(async () => {
      await Promise.resolve();
      throw error;
    }).run(),
  ).rejects.toBe(error);
});

test.concurrent("short WASI random reads fill typed array slices and UUIDs", () => {
  const crypto = createRandomCrypto((remaining) => Uint8Array.of(Number(remaining)));
  const buffer = Uint8Array.of(9, 0, 0, 0, 9);
  const view = buffer.subarray(1, 4);
  expect(crypto.getRandomValues(view)).toBe(view);
  expect([...buffer]).toEqual([9, 3, 2, 1, 9]);
  expect(crypto.randomUUID()).toBe("100f0e0d-0c0b-4a09-8807-060504030201");
  expect(() => createRandomCrypto(() => new Uint8Array()).randomUUID()).toThrow(
    "Invalid byte count",
  );
});
