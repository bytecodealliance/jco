import { describe, expect, test } from "vitest";

import { Blob, File } from "../../src/wintertc/blob.js";
import type { ReadableStream } from "../../src/wintertc/streams/index.js";

/**
 * Read a byte stream to one array.
 *
 * @param stream - The stream.
 * @returns The bytes.
 */
async function readBytes(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const reader = stream.getReader();
  const bytes: number[] = [];
  for (;;) {
    const result = await reader.read();
    if (result.done) {
      return bytes;
    }
    for (const byte of result.value as Uint8Array) {
      bytes.push(byte);
    }
  }
}

describe("Blob", () => {
  test("concatenates strings and bytes", async () => {
    const blob = new Blob(["ab", new Uint8Array([0x63]), "é"]);
    expect(blob.size).toBe(5);
    expect(await blob.text()).toBe("abcé");
    expect(Array.from(await blob.bytes())).toEqual([0x61, 0x62, 0x63, 0xc3, 0xa9]);
    expect(new Uint8Array(await blob.arrayBuffer()).byteLength).toBe(5);
  });

  test("accepts ArrayBuffers and Blobs as parts", async () => {
    const inner = new Blob(["xy"]);
    expect(await new Blob([inner, "z"]).text()).toBe("xyz");
    expect(await new Blob([new Uint8Array([0x41, 0x42]).buffer, "C"]).text()).toBe("ABC");
  });

  test("copies its parts", async () => {
    const bytes = new Uint8Array([1, 2]);
    const blob = new Blob([bytes]);
    bytes[0] = 9;
    expect(Array.from(await blob.bytes())).toEqual([1, 2]);
  });

  test("empty blob", async () => {
    const blob = new Blob();
    expect(blob.size).toBe(0);
    expect(blob.type).toBe("");
    expect(await blob.text()).toBe("");
  });

  test("normalises type", () => {
    expect(new Blob([], { type: "Text/HTML" }).type).toBe("text/html");
    expect(new Blob([], { type: "text/é" }).type).toBe("");
    expect(new Blob([], { type: "a\u0000b" }).type).toBe("");
  });

  test("endings", async () => {
    expect(await new Blob(["a\r\nb\rc\n"], { endings: "native" }).text()).toBe("a\nb\nc\n");
    expect(await new Blob(["a\r\nb"], { endings: "transparent" }).text()).toBe("a\r\nb");
    expect(() => new Blob([], { endings: "bogus" as "native" })).toThrow(TypeError);
  });

  test("slice with positive, negative and clamped positions", async () => {
    const blob = new Blob(["abcdef"], { type: "text/plain" });
    expect(await blob.slice(1, 3).text()).toBe("bc");
    expect(await blob.slice(-2).text()).toBe("ef");
    expect(await blob.slice(-100, 100).text()).toBe("abcdef");
    expect(await blob.slice(4, 2).text()).toBe("");
    expect(blob.slice(0, 1).type).toBe("");
    expect(blob.slice(0, 1, "Foo/Bar").type).toBe("foo/bar");
    expect(await blob.slice(1, 5).slice(1, 3).text()).toBe("cd");
  });

  test("stream() yields the contents, in chunks of at most 64 KiB", async () => {
    const big = new Uint8Array(150000);
    for (let i = 0; i < big.length; i++) {
      big[i] = i & 0xff;
    }
    const blob = new Blob([big]);
    const bytes = await readBytes(blob.stream());
    expect(bytes.length).toBe(150000);
    expect(bytes[149999]).toBe(149999 & 0xff);
    const reader = blob.stream().getReader();
    expect(((await reader.read()).value as Uint8Array).byteLength).toBe(65536);
  });

  test("stream() supports BYOB readers and leaves the blob intact", async () => {
    const blob = new Blob(["hello"]);
    const reader = blob.stream().getReader({ mode: "byob" });
    const result = await reader.read(new Uint8Array(3));
    expect(Array.from(result.value as Uint8Array)).toEqual([0x68, 0x65, 0x6c]);
    expect(await blob.text()).toBe("hello");
  });

  test("textStream() decodes the contents as UTF-8", async () => {
    const reader = new Blob(["h\u00e9llo"], { type: "text/plain;charset=latin1" })
      .textStream()
      .getReader();
    let text = "";
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      text += result.value;
    }
    expect(text).toBe("h\u00e9llo");
  });

  test("slice positions use WebIDL [Clamp] rounding", async () => {
    const blob = new Blob(["abcd"]);
    expect(await blob.slice(1.5).text()).toBe("cd");
    expect(await blob.slice(2.5).text()).toBe("cd");
    expect(await blob.slice(0, 0.5).text()).toBe("");
  });

  test("detached buffers count as empty parts", async () => {
    const buffer = new ArrayBuffer(4);
    const view = new Uint8Array(buffer, 1, 2);
    // Detach it (componentize-qjs has no `structuredClone`, but has `ArrayBuffer#transfer`).
    (buffer as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
    expect(buffer.byteLength).toBe(0);
    expect(await new Blob([buffer, "x", view]).text()).toBe("x");
  });

  test("rejects a non-object options bag", () => {
    expect(() => new Blob([], 123 as unknown as { type: string })).toThrow(TypeError);
  });

  test("accepts any iterable as blobParts", async () => {
    /**
     * Yield mixed parts.
     *
     * @returns The parts.
     */
    function* parts(): Generator<string | Uint8Array> {
      yield "a";
      yield new Uint8Array([0x62]);
    }
    expect(await new Blob(parts()).text()).toBe("ab");
    expect(await new Blob(new Set(["x", "y"])).text()).toBe("xy");
    // A String object is iterable: each character is one part.
    expect(await new Blob(new String("hi") as unknown as string[]).text()).toBe("hi");
  });

  test("converts other parts to scalar value strings", async () => {
    expect(await new Blob([12 as unknown as string, "\uD800"]).text()).toBe("12\uFFFD");
    expect(() => new Blob([Symbol("s") as unknown as string])).toThrow(TypeError);
  });

  test("rejects a blobParts that isn't an iterable object", () => {
    expect(() => new Blob("abc" as unknown as string[])).toThrow(TypeError);
    expect(() => new Blob({} as unknown as string[])).toThrow(TypeError);
    expect(() => new Blob(null as unknown as string[])).toThrow(TypeError);
  });

  test("has a toStringTag", () => {
    expect(Object.prototype.toString.call(new Blob())).toBe("[object Blob]");
  });
});

describe("File", () => {
  test("has a name, type and lastModified", async () => {
    const file = new File(["data"], "a.txt", { type: "text/plain", lastModified: 1234 });
    expect(file).toBeInstanceOf(Blob);
    expect(file.name).toBe("a.txt");
    expect(file.type).toBe("text/plain");
    expect(file.lastModified).toBe(1234);
    expect(await file.text()).toBe("data");
    expect(file.slice(0, 2)).not.toBeInstanceOf(File);
  });

  test("lastModified defaults to the wall clock", () => {
    const before = Date.now();
    const file = new File([], "x");
    expect(file.lastModified).toBeGreaterThanOrEqual(before);
    expect(file.lastModified).toBeLessThanOrEqual(Date.now());
    expect(Number.isInteger(file.lastModified)).toBe(true);
  });

  test("converts its arguments in order", () => {
    const order: string[] = [];
    const bits = {
      *[Symbol.iterator](): Generator<string> {
        order.push("bits");
        yield "x";
      },
    };
    const name = {
      toString(): string {
        order.push("name");
        return "n";
      },
    };
    const options = {
      get endings(): "transparent" {
        order.push("endings");
        return "transparent";
      },
      get type(): string {
        order.push("type");
        return "";
      },
      get lastModified(): number {
        order.push("lastModified");
        return 1;
      },
    };
    const file = new File(bits, name as unknown as string, options);
    expect(order).toEqual(["bits", "name", "endings", "type", "lastModified"]);
    expect(file.name).toBe("n");
  });

  test("has a toStringTag", () => {
    expect(Object.prototype.toString.call(new File([], "x", { lastModified: 0 }))).toBe(
      "[object File]",
    );
  });

  test("requires a name", () => {
    expect(() => new (File as unknown as new (bits: string[]) => File)(["x"])).toThrow(TypeError);
  });
});
