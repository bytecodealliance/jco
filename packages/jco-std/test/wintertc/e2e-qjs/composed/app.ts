/**
 * A `wasi:cli/command@0.3.0` program that runs the basic checks, then uses the APIs backed by the
 * `url`, `compression` and `crypto` Rust components.
 */
import {
  CompressionStream,
  DecompressionStream,
  ReadableStream,
  TextDecoder,
  TextEncoder,
  URL,
  console,
  crypto,
} from "../../../../src/wintertc/index.js";
import type { ReadableStreamDefaultController } from "../../../../src/wintertc/index.js";
import { command } from "../command.js";
import { basicChecks } from "../basic/checks.js";

/**
 * Collect a byte stream into one array.
 *
 * @param stream - The stream.
 * @returns The bytes.
 */
async function readBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) {
      break;
    }
    chunks.push(value);
    length += value.length;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/**
 * A stream that yields `bytes` in one chunk.
 *
 * @param bytes - The bytes.
 * @returns The stream.
 */
function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Lowercase hexadecimal.
 *
 * @param bytes - The bytes.
 * @returns The hex string.
 */
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Print the checks of the Rust-backed APIs. */
async function composedChecks(): Promise<void> {
  // URL.
  const url = new URL("../b/./c?x=1#frag", "https://user:pw@EXAMPLE.com:443/a/z");
  url.searchParams.append("y", "2 3");
  console.log(`url: ${url.href} host=${url.host} origin=${url.origin}`);
  console.log(
    `url idna: ${new URL("https://münchen.de/").hostname} canParse(bad)=${URL.canParse("http://[::1")}`,
  );

  // CompressionStream and DecompressionStream round trip.
  const text = "compress me ".repeat(100);
  const gzipped = await readBytes(
    streamOf(new TextEncoder().encode(text)).pipeThrough(new CompressionStream("gzip")),
  );
  const restored = await readBytes(streamOf(gzipped).pipeThrough(new DecompressionStream("gzip")));
  const roundTrip = new TextDecoder().decode(restored) === text;
  console.log(
    `compression: gzip magic=${gzipped[0] === 0x1f && gzipped[1] === 0x8b} smaller=${gzipped.length < text.length} round trip=${roundTrip}`,
  );

  // crypto.subtle.digest.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc"));
  console.log(`subtle: sha-256(abc)=${hex(new Uint8Array(digest))}`);
}

export const run = command(async () => {
  await basicChecks();
  await composedChecks();
});
