import { describe, expect, test } from "vitest";

import { Blob, File } from "../../src/wintertc/blob.js";
import {
  FormData,
  formDataEntries,
  parseMultipart,
  serializeMultipart,
} from "../../src/wintertc/form-data.js";
import { utf8Decode, utf8Encode } from "../../src/wintertc/internal/utf8.js";
import { Response } from "../../src/wintertc/response.js";

/**
 * Collect a form's entries through forEach.
 *
 * @param form - The form.
 * @returns `[name, value]` pairs.
 */
function pairs(form: FormData): Array<[string, string | File]> {
  const out: Array<[string, string | File]> = [];
  form.forEach((value, name) => out.push([name, value]));
  return out;
}

describe("FormData", () => {
  test("append, get, getAll, has, set, delete", () => {
    const form = new FormData();
    form.append("a", "1");
    form.append("b", "2");
    form.append("a", "3");
    expect(form.get("a")).toBe("1");
    expect(form.getAll("a")).toEqual(["1", "3"]);
    expect(form.has("b")).toBe(true);
    form.set("a", "9");
    expect(pairs(form)).toEqual([
      ["a", "9"],
      ["b", "2"],
    ]);
    form.delete("a");
    expect(form.get("a")).toBeNull();
  });

  test("Blobs become Files", () => {
    const form = new FormData();
    form.append("blob", new Blob(["x"], { type: "text/plain" }));
    form.append("named", new Blob(["y"]), "y.bin");
    const file = new File(["z"], "orig.txt", { type: "text/x", lastModified: 5 });
    form.append("file", file);
    form.append("renamed", file, "new.txt");

    const blob = form.get("blob");
    expect(blob).toBeInstanceOf(File);
    expect((blob as File).name).toBe("blob");
    expect((blob as File).type).toBe("text/plain");
    expect((form.get("named") as File).name).toBe("y.bin");
    expect(form.get("file")).toBe(file);
    const renamed = form.get("renamed") as File;
    expect(renamed.name).toBe("new.txt");
    expect(renamed.lastModified).toBe(5);
    expect(() => form.append("s", "v", "name")).toThrow(TypeError);
  });

  test("keys, values, entries and Symbol.iterator", () => {
    const form = new FormData();
    form.append("a", "1");
    form.append("b", "2");
    form.append("a", "3");
    expect([...form.keys()]).toEqual(["a", "b", "a"]);
    expect([...form.values()]).toEqual(["1", "2", "3"]);
    expect([...form.entries()]).toEqual([
      ["a", "1"],
      ["b", "2"],
      ["a", "3"],
    ]);
    expect([...form]).toEqual([...form.entries()]);
  });

  test("iterators reflect changes made during iteration", () => {
    const form = new FormData();
    form.append("a", "1");
    form.append("b", "2");
    const seen: string[] = [];
    for (const [name] of form) {
      seen.push(name);
      if (name === "a") {
        form.delete("b");
        form.append("c", "3");
      }
    }
    expect(seen).toEqual(["a", "c"]);
  });

  test("forEach passes thisArg, and toStringTag", () => {
    const form = new FormData();
    form.append("a", "1");
    const context = { calls: 0 };
    form.forEach(function (this: { calls: number }) {
      this.calls++;
    }, context);
    expect(context.calls).toBe(1);
    expect(Object.prototype.toString.call(form)).toBe("[object FormData]");
  });

  test("multipart serialization escapes names and normalizes newlines", async () => {
    const form = new FormData();
    form.append('a"b\nc', "line1\nline2\rline3");
    form.append("f", new File(["data"], 'f".txt', { type: "", lastModified: 0 }));
    const multipart = serializeMultipart(formDataEntries(form), "BOUNDARY");
    const parts: Uint8Array[] = [];
    for (const segment of multipart.segments) {
      parts.push(segment.bytes ?? new Uint8Array(await (segment.file as Blob).arrayBuffer()));
    }
    const text = parts.map((part) => utf8Decode(part, false)).join("");
    expect(text).toBe(
      "--BOUNDARY\r\n" +
        'Content-Disposition: form-data; name="a%22b%0D%0Ac"\r\n\r\n' +
        "line1\r\nline2\r\nline3\r\n" +
        "--BOUNDARY\r\n" +
        'Content-Disposition: form-data; name="f"; filename="f%22.txt"\r\n' +
        "Content-Type: application/octet-stream\r\n\r\n" +
        "data\r\n" +
        "--BOUNDARY--\r\n",
    );
    expect(multipart.length).toBe(utf8Encode(text).length);
  });

  test("multipart parsing", async () => {
    const body =
      "preamble\r\n--XyZ\r\n" +
      'Content-Disposition: form-data; name="field"\r\n\r\n' +
      "héllo\r\n" +
      "--XyZ\r\n" +
      'Content-Disposition: form-data; name="up"; filename="a.txt"\r\n' +
      "Content-Type: text/csv\r\n\r\n" +
      "1,2\r\n3,4\r\n" +
      "--XyZ--\r\nepilogue";
    const entries = parseMultipart(utf8Encode(body), "XyZ");
    expect(entries.length).toBe(2);
    expect(entries[0]?.text).toBe("héllo");
    const file = entries[1]?.file as File;
    expect(file.name).toBe("a.txt");
    expect(file.type).toBe("text/csv");
    expect(await file.text()).toBe("1,2\r\n3,4");
    expect(() => parseMultipart(utf8Encode("--XyZ\r\nbroken"), "XyZ")).toThrow(TypeError);
  });

  test("round-trips through a Response body", async () => {
    const form = new FormData();
    form.append("k", "v");
    form.append("f", new File(["bytes"], "b.bin", { type: "application/x-test", lastModified: 0 }));
    const response = new Response(form);
    expect(response.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const parsed = await response.formData();
    expect(parsed.get("k")).toBe("v");
    const file = parsed.get("f") as File;
    expect(file.name).toBe("b.bin");
    expect(file.type).toBe("application/x-test");
    expect(await file.text()).toBe("bytes");
  });

  test("parses urlencoded bodies", async () => {
    const response = new Response("a=1&b=x+y", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const form = await response.formData();
    expect(form.get("b")).toBe("x y");
    await expect(
      new Response("x", { headers: { "content-type": "text/plain" } }).formData(),
    ).rejects.toThrow(TypeError);
  });
});
