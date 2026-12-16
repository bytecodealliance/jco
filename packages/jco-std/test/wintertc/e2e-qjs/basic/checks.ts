/**
 * Exercises the WinterTC APIs that need only WASI (plus the encoding and crypto components that
 * their modules import), printing one deterministic line per check to stdout.
 */
import {
  Blob,
  Headers,
  ReadableStream,
  TextDecoder,
  TextEncoder,
  TransformStream,
  URLSearchParams,
  clearTimeout,
  console,
  crypto,
  performance,
  queueMicrotask,
  setTimeout,
} from "../../../../src/wintertc/index.js";
import type {
  ReadableStreamDefaultController,
  TransformStreamDefaultController,
} from "../../../../src/wintertc/index.js";

/**
 * Resolve after `ms` milliseconds, on `setTimeout`.
 *
 * @param ms - The delay.
 * @returns A promise that resolves after the delay.
 */
function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => resolve(), ms);
  });
}

/**
 * Read a byte stream to the end and decode it as UTF-8.
 *
 * @param stream - The stream.
 * @returns The text.
 */
async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Print every check. */
export async function basicChecks(): Promise<void> {
  // TextEncoder and TextDecoder, including non-ASCII and a streaming split inside a code point.
  const encoded = new TextEncoder().encode("héllo €");
  console.log(`encoding: ${encoded.length} bytes, ${Array.from(encoded.subarray(6)).join(",")}`);
  const decoder = new TextDecoder();
  const split =
    decoder.decode(encoded.subarray(0, 7), { stream: true }) + decoder.decode(encoded.subarray(7));
  console.log(`decoding: ${split} fatal=${new TextDecoder("utf-8", { fatal: true }).fatal}`);

  // URLSearchParams.
  const params = new URLSearchParams("b=2&a=1&a=3&c=%20x+y");
  params.sort();
  params.append("d", "é&=");
  console.log(`search params: ${params.toString()} all(a)=${params.getAll("a").join("|")}`);

  // Headers.
  const headers = new Headers({ "Content-Type": "text/plain" });
  headers.append("X-Multi", "one");
  headers.append("x-multi", "two");
  const names: string[] = [];
  headers.forEach((value, name) => {
    names.push(`${name}=${value}`);
  });
  console.log(`headers: ${names.join("; ")} has=${headers.has("content-type")}`);

  // Blob.
  const blob = new Blob(["abc", encoded, "!"], { type: "Text/Plain" });
  console.log(
    `blob: size=${blob.size} type=${blob.type} slice=${await blob.slice(1, 3).text()} text=${await blob.text()}`,
  );

  // ReadableStream through a TransformStream.
  const words = ["streams ", "are ", "here"];
  const source = new ReadableStream<string>({
    start(controller: ReadableStreamDefaultController<string>): void {
      for (const word of words) {
        controller.enqueue(word);
      }
      controller.close();
    },
  });
  const upper = new TransformStream<string, Uint8Array>({
    transform(chunk: string, controller: TransformStreamDefaultController<Uint8Array>): void {
      controller.enqueue(new TextEncoder().encode(chunk.toUpperCase()));
    },
  });
  console.log(`streams: ${await readText(source.pipeThrough(upper))}`);

  // crypto.getRandomValues and crypto.randomUUID.
  const uuid = crypto.randomUUID();
  const uuidOk = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid);
  const random = crypto.getRandomValues(new Uint8Array(64));
  console.log(
    `crypto: uuid v4=${uuidOk} distinct=${uuid !== crypto.randomUUID()} random nonzero=${random.some((byte) => byte !== 0)}`,
  );

  // Timers and performance: an awaited setTimeout, a cleared one, and microtask ordering.
  const order: string[] = [];
  const start = performance.now();
  const cleared = setTimeout(() => order.push("cleared timer ran"), 5);
  clearTimeout(cleared);
  setTimeout(() => order.push("timeout 20"), 20);
  setTimeout(() => order.push("timeout 10"), 10);
  queueMicrotask(() => order.push("microtask"));
  await delay(40);
  const elapsed = performance.now() - start;
  console.log(
    `timers: ${order.join(", ")}; waited>=40ms=${elapsed >= 40} waited<2s=${elapsed < 2000}`,
  );
  console.log(
    `performance: timeOrigin plausible=${performance.timeOrigin > 1.6e12} now>=0=${performance.now() >= 0}`,
  );

  // console: format specifiers, levels and groups.
  console.log("console: %s=%d", "answer", 42);
  console.group("group");
  console.info("indented", true, null);
  console.groupEnd();
  console.error("to stderr");
}
