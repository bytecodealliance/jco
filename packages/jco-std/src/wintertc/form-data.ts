/**
 * `FormData` (XMLHttpRequest standard), plus the `multipart/form-data` serializer (HTML standard)
 * and parser (RFC 7578) that `Request` and `Response` bodies use.
 *
 * Spec deviations:
 * - The constructor's `form` argument can only be absent: there is no `HTMLFormElement` to read
 *   entries from (any other value throws `TypeError`, as a non-form value does in the spec), and
 *   there is no `submitter`.
 * - The iterators returned by `keys()`, `values()`, `entries()` and `[Symbol.iterator]()` are
 *   generator objects, not objects with the WebIDL "FormData Iterator" prototype. They iterate the
 *   live entry list, as specified.
 * - `Symbol.toStringTag` is an accessor on the prototype rather than a data property.
 *
 * Multipart parsing (Fetch leaves the details to RFC 7578): parts must be delimited exactly as the
 * RFC specifies; a preamble and epilogue are ignored; `Content-Disposition` must be `form-data`
 * with a `name`; `filename*` is ignored; names and filenames are taken as UTF-8 and the HTML
 * escapes `%0A`, `%0D` and `%22` are not reversed; a file part without `Content-Type` gets
 * `text/plain` (RFC 7578 section 4.4). Anything malformed rejects with `TypeError`. An empty
 * body parses as an empty form.
 *
 * Multipart serialization follows the HTML algorithm, except that a form with no entries
 * serializes to an empty body (no closing delimiter), as browsers do and WPT expects. The boundary
 * comes from `Math.random`, not the host's random source, so serializing needs no host port.
 */
import { Blob, File } from "./blob.js";
import { isHttpWhitespace } from "./headers.js";
import { concatBytes, toUSVString, utf8Decode, utf8Encode } from "./internal/utf8.js";

/** A form entry's value: a string or a `File`. */
export type FormDataEntryValue = string | File;

/** One form entry. Exactly one of `text` and `file` is non-null. */
export class FormDataEntry {
  name: string;
  text: string | null;
  file: File | null;

  constructor(name: string, text: string | null, file: File | null) {
    this.name = name;
    this.text = text;
    this.file = file;
  }

  /** The entry's value. */
  get value(): FormDataEntryValue {
    if (this.file !== null) {
      return this.file;
    }
    return this.text ?? "";
  }
}

/**
 * Create an entry (XHR "create an entry").
 *
 * @param name - The entry name.
 * @param value - A string, or a `Blob` (converted to a `File`).
 * @param filename - The file name for a `Blob` value.
 * @returns The entry.
 */
function createEntry(
  name: string,
  value: string | Blob,
  filename: string | undefined,
): FormDataEntry {
  const key = toUSVString(name);
  if (!(value instanceof Blob)) {
    if (filename !== undefined) {
      throw new TypeError("A filename can only be given with a Blob value");
    }
    return new FormDataEntry(key, toUSVString(value), null);
  }

  let file: File;
  if (value instanceof File && filename === undefined) {
    file = value;
  } else if (value instanceof File) {
    file = new File([value], toUSVString(filename ?? ""), {
      type: value.type,
      lastModified: value.lastModified,
    });
  } else {
    file = new File([value], filename === undefined ? "blob" : toUSVString(filename), {
      type: value.type,
    });
  }
  return new FormDataEntry(key, null, file);
}

/** Form entries: an ordered list of names with string or `File` values. */
export class FormData {
  private list: FormDataEntry[] = [];

  /**
   * Create an empty form.
   *
   * @param form - Must be absent: there are no form elements to read entries from.
   * @throws TypeError if `form` is given (including `null`), as for a value that isn't an
   *   `HTMLFormElement`.
   */
  constructor(form?: undefined) {
    if (form !== undefined) {
      throw new TypeError("FormData can't be constructed from a form element here");
    }
  }

  /**
   * Add an entry at the end.
   *
   * @param name - The entry name.
   * @param value - A string, or a `Blob` (stored as a `File`).
   * @param filename - For a `Blob`, the file name (default `"blob"`, or the `File`'s own name).
   * @throws TypeError if `filename` is given with a string value.
   */
  append(name: string, value: string | Blob, filename?: string): void {
    this.list.push(createEntry(name, value, filename));
  }

  /**
   * Remove every entry with this name.
   *
   * @param name - The entry name.
   */
  delete(name: string): void {
    const key = toUSVString(name);
    this.list = this.list.filter((entry) => entry.name !== key);
  }

  /**
   * The value of the first entry with this name.
   *
   * @param name - The entry name.
   * @returns The value, or `null` if there is none.
   */
  get(name: string): FormDataEntryValue | null {
    const key = toUSVString(name);
    for (const entry of this.list) {
      if (entry.name === key) {
        return entry.value;
      }
    }
    return null;
  }

  /**
   * The values of every entry with this name, in order.
   *
   * @param name - The entry name.
   * @returns The values.
   */
  getAll(name: string): FormDataEntryValue[] {
    const key = toUSVString(name);
    const values: FormDataEntryValue[] = [];
    for (const entry of this.list) {
      if (entry.name === key) {
        values.push(entry.value);
      }
    }
    return values;
  }

  /**
   * Whether an entry with this name exists.
   *
   * @param name - The entry name.
   * @returns `true` if there is one.
   */
  has(name: string): boolean {
    const key = toUSVString(name);
    for (const entry of this.list) {
      if (entry.name === key) {
        return true;
      }
    }
    return false;
  }

  /**
   * Replace the first entry with this name and remove the others, or append if there is none.
   *
   * @param name - The entry name.
   * @param value - A string, or a `Blob` (stored as a `File`).
   * @param filename - For a `Blob`, the file name.
   * @throws TypeError if `filename` is given with a string value.
   */
  set(name: string, value: string | Blob, filename?: string): void {
    const created = createEntry(name, value, filename);
    const next: FormDataEntry[] = [];
    let found = false;
    for (const entry of this.list) {
      if (entry.name !== created.name) {
        next.push(entry);
      } else if (!found) {
        found = true;
        next.push(created);
      }
    }
    if (!found) {
      next.push(created);
    }
    this.list = next;
  }

  /**
   * Call `callback` for each entry, in order. Entries added during the walk are visited too.
   *
   * @param callback - Called with the value, the name and this object.
   * @param thisArg - The `this` value for `callback`.
   * @throws TypeError if `callback` is not callable.
   */
  forEach(
    callback: (value: FormDataEntryValue, name: string, parent: FormData) => void,
    thisArg?: unknown,
  ): void {
    if (typeof callback !== "function") {
      throw new TypeError("FormData.forEach callback must be a function");
    }
    for (let i = 0; i < this.list.length; i++) {
      const entry = this.list[i];
      if (entry !== undefined) {
        Reflect.apply(callback, thisArg, [entry.value, entry.name, this]);
      }
    }
  }

  /**
   * The `[name, value]` pairs, in order.
   *
   * @returns An iterator over the live entry list.
   */
  entries(): IterableIterator<[string, FormDataEntryValue]> {
    return this.iterate((entry: FormDataEntry): [string, FormDataEntryValue] => [
      entry.name,
      entry.value,
    ]);
  }

  /**
   * The entry names, in order (repeated names repeat).
   *
   * @returns An iterator over the live entry list.
   */
  keys(): IterableIterator<string> {
    return this.iterate((entry: FormDataEntry): string => entry.name);
  }

  /**
   * The entry values, in order.
   *
   * @returns An iterator over the live entry list.
   */
  values(): IterableIterator<FormDataEntryValue> {
    return this.iterate((entry: FormDataEntry): FormDataEntryValue => entry.value);
  }

  /**
   * The same as {@link FormData.entries}.
   *
   * @returns An iterator over the live entry list.
   */
  [Symbol.iterator](): IterableIterator<[string, FormDataEntryValue]> {
    return this.entries();
  }

  /** `"FormData"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "FormData";
  }

  /**
   * Walk the entry list by index, so entries added or removed during iteration are reflected
   * (WebIDL pair iterator semantics).
   *
   * @param select - Builds the yielded value from an entry.
   * @returns The iterator.
   */
  private *iterate<T>(select: (entry: FormDataEntry) => T): Generator<T, undefined, unknown> {
    for (let i = 0; ; i++) {
      const entry = this.list[i];
      if (entry === undefined) {
        return undefined;
      }
      yield select(entry);
    }
  }
}

/**
 * The entries of a `FormData`. Internal.
 *
 * @param form - The form.
 * @returns A copy of the entry list.
 */
export function formDataEntries(form: FormData): FormDataEntry[] {
  return form["list"].slice();
}

/**
 * Append a ready-made entry, skipping conversion. Internal: used by the parsers.
 *
 * @param form - The form.
 * @param entry - The entry.
 */
export function appendFormDataEntry(form: FormData, entry: FormDataEntry): void {
  form["list"].push(entry);
}

// ---------------------------------------------------------------------------
// multipart/form-data serialization
// ---------------------------------------------------------------------------

/** A piece of a serialized multipart body: literal bytes, or a file's contents. */
export class MultipartSegment {
  bytes: Uint8Array | null;
  file: Blob | null;

  constructor(bytes: Uint8Array | null, file: Blob | null) {
    this.bytes = bytes;
    this.file = file;
  }
}

/** A serialized multipart body, before file contents are read. */
export class MultipartBody {
  /** The boundary, without leading dashes. */
  boundary: string;
  segments: MultipartSegment[];
  /** Total length in bytes. */
  length: number;

  constructor(boundary: string, segments: MultipartSegment[], length: number) {
    this.boundary = boundary;
    this.segments = segments;
    this.length = length;
  }
}

/**
 * Replace lone CR and lone LF with CRLF.
 *
 * @param input - The string.
 * @returns The string with normalized line breaks.
 */
function normalizeNewlines(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const char = input.charAt(i);
    if (char === "\r") {
      out += "\r\n";
      if (input.charAt(i + 1) === "\n") {
        i++;
      }
    } else if (char === "\n") {
      out += "\r\n";
    } else {
      out += char;
    }
  }
  return out;
}

/**
 * Escape a name or filename for a `Content-Disposition` parameter: LF, CR and `"` become
 * `%0A`, `%0D` and `%22`.
 *
 * @param input - The name.
 * @returns The escaped name.
 */
function escapeDispositionValue(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const char = input.charAt(i);
    if (char === "\n") {
      out += "%0A";
    } else if (char === "\r") {
      out += "%0D";
    } else if (char === '"') {
      out += "%22";
    } else {
      out += char;
    }
  }
  return out;
}

/** Characters for boundary generation. */
const BOUNDARY_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * Generate a boundary. It doesn't need to be cryptographically random, only unlikely to occur in
 * the content.
 *
 * @returns A new boundary string.
 */
export function generateBoundary(): string {
  let out = "----WinterTCFormBoundary";
  for (let i = 0; i < 24; i++) {
    out += BOUNDARY_CHARS.charAt(Math.floor(Math.random() * BOUNDARY_CHARS.length));
  }
  return out;
}

/**
 * Serialize form entries as `multipart/form-data` (HTML "multipart/form-data encoding algorithm",
 * UTF-8).
 *
 * @param entries - The entries.
 * @param boundary - The boundary to use.
 * @returns The body, with file contents left as `Blob` segments.
 */
export function serializeMultipart(entries: FormDataEntry[], boundary: string): MultipartBody {
  const segments: MultipartSegment[] = [];
  let length = 0;
  let pending = "";

  // Literal text accumulates in `pending` and is flushed as one segment before each file.
  const flush = (): void => {
    if (pending === "") {
      return;
    }
    const bytes = utf8Encode(pending);
    segments.push(new MultipartSegment(bytes, null));
    length += bytes.length;
    pending = "";
  };

  for (const entry of entries) {
    const name = escapeDispositionValue(normalizeNewlines(entry.name));
    pending += "--" + boundary + "\r\n" + 'Content-Disposition: form-data; name="' + name + '"';
    if (entry.file !== null) {
      const file = entry.file;
      pending += '; filename="' + escapeDispositionValue(file.name) + '"\r\n';
      pending +=
        "Content-Type: " + (file.type === "" ? "application/octet-stream" : file.type) + "\r\n\r\n";
      flush();
      segments.push(new MultipartSegment(null, file));
      length += file.size;
      pending += "\r\n";
    } else {
      pending += "\r\n\r\n" + normalizeNewlines(entry.text ?? "") + "\r\n";
    }
  }
  // An empty form serializes to an empty body, as browsers do, not to a lone closing delimiter.
  if (entries.length > 0) {
    pending += "--" + boundary + "--\r\n";
  }
  flush();
  return new MultipartBody(boundary, segments, length);
}

// ---------------------------------------------------------------------------
// multipart/form-data parsing
// ---------------------------------------------------------------------------

/**
 * Find `needle` in `haystack` at or after `from`.
 *
 * @param haystack - The bytes to search.
 * @param needle - The bytes to find.
 * @param from - The first index to try.
 * @returns The index, or -1.
 */
function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0] ?? 0;
  const last = haystack.length - needle.length;
  for (
    let i = haystack.indexOf(first, from);
    i >= 0 && i <= last;
    i = haystack.indexOf(first, i + 1)
  ) {
    let match = true;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      return i;
    }
  }
  return -1;
}

/**
 * Whether `bytes` at `at` start with the two bytes `a`, `b`.
 *
 * @param bytes - The bytes.
 * @param at - The index.
 * @param a - First byte.
 * @param b - Second byte.
 * @returns `true` on a match.
 */
function startsWithPair(bytes: Uint8Array, at: number, a: number, b: number): boolean {
  return bytes[at] === a && bytes[at + 1] === b;
}

/** Parsed `Content-Disposition` parameters of one part. */
class Disposition {
  name: string | null = null;
  filename: string | null = null;

  constructor() {}
}

/**
 * Parse a `Content-Disposition: form-data; name="…"; filename="…"` header value.
 *
 * @param value - The header value.
 * @returns The parameters, or `null` if it isn't `form-data`.
 */
function parseDisposition(value: string): Disposition | null {
  let position = 0;
  const skipSpace = (): void => {
    while (position < value.length && isHttpWhitespace(value.charCodeAt(position))) {
      position++;
    }
  };

  skipSpace();
  let end = value.indexOf(";", position);
  if (end < 0) {
    end = value.length;
  }
  if (value.substring(position, end).trim().toLowerCase() !== "form-data") {
    return null;
  }
  position = end;

  const result = new Disposition();
  while (position < value.length) {
    position++;
    skipSpace();
    const equals = value.indexOf("=", position);
    if (equals < 0) {
      break;
    }
    const name = value.substring(position, equals).trim().toLowerCase();
    position = equals + 1;
    skipSpace();

    let param = "";
    if (value.charAt(position) === '"') {
      position++;
      while (position < value.length && value.charAt(position) !== '"') {
        if (value.charAt(position) === "\\" && position + 1 < value.length) {
          position++;
        }
        param += value.charAt(position);
        position++;
      }
      position++;
      while (position < value.length && value.charAt(position) !== ";") {
        position++;
      }
    } else {
      let paramEnd = value.indexOf(";", position);
      if (paramEnd < 0) {
        paramEnd = value.length;
      }
      param = value.substring(position, paramEnd).trim();
      position = paramEnd;
    }

    if (name === "name") {
      result.name = param;
    } else if (name === "filename") {
      result.filename = param;
    }
  }
  return result;
}

/**
 * Parse a `multipart/form-data` body into form entries.
 *
 * @param body - The body bytes.
 * @param boundary - The boundary from the `Content-Type` parameters.
 * @returns The entries, in order.
 * @throws TypeError if the body is malformed.
 */
export function parseMultipart(body: Uint8Array, boundary: string): FormDataEntry[] {
  const malformed = (): TypeError => new TypeError("Failed to parse multipart/form-data body");
  const delimiter = utf8Encode("--" + boundary);
  const entries: FormDataEntry[] = [];

  // An empty body is an empty form (the serialization of a form with no entries).
  if (body.length === 0) {
    return entries;
  }

  // The first delimiter starts the body or follows a CRLF that ends the preamble.
  let position = indexOfBytes(body, delimiter, 0);
  while (position > 0 && !startsWithPair(body, position - 2, 0x0d, 0x0a)) {
    position = indexOfBytes(body, delimiter, position + 1);
  }
  if (position < 0) {
    throw malformed();
  }

  const nextDelimiter = concatBytes([new Uint8Array([0x0d, 0x0a]), delimiter]);
  for (;;) {
    position += delimiter.length;
    if (startsWithPair(body, position, 0x2d, 0x2d)) {
      return entries;
    }

    // Transport padding, then CRLF.
    while (body[position] === 0x20 || body[position] === 0x09) {
      position++;
    }
    if (!startsWithPair(body, position, 0x0d, 0x0a)) {
      throw malformed();
    }
    position += 2;

    // Part headers end at an empty line.
    let name: string | null = null;
    let filename: string | null = null;
    let contentType: string | null = null;
    for (;;) {
      if (startsWithPair(body, position, 0x0d, 0x0a)) {
        position += 2;
        break;
      }
      let lineEnd = position;
      while (lineEnd < body.length && !startsWithPair(body, lineEnd, 0x0d, 0x0a)) {
        lineEnd++;
      }
      if (lineEnd >= body.length) {
        throw malformed();
      }
      const line = utf8Decode(body.subarray(position, lineEnd), false);
      position = lineEnd + 2;

      const colon = line.indexOf(":");
      if (colon <= 0) {
        throw malformed();
      }
      const headerName = line.substring(0, colon).trim().toLowerCase();
      const headerValue = line.substring(colon + 1).trim();
      if (headerName === "content-disposition") {
        const disposition = parseDisposition(headerValue);
        if (disposition === null || disposition.name === null) {
          throw malformed();
        }
        name = disposition.name;
        filename = disposition.filename;
      } else if (headerName === "content-type") {
        contentType = headerValue;
      }
    }
    if (name === null) {
      throw malformed();
    }

    // The content runs to the next CRLF + delimiter.
    const end = indexOfBytes(body, nextDelimiter, position);
    if (end < 0) {
      throw malformed();
    }
    const content = body.slice(position, end);
    position = end + 2;

    if (filename !== null) {
      const file = new File([content], filename, { type: contentType ?? "text/plain" });
      entries.push(new FormDataEntry(name, null, file));
    } else {
      entries.push(new FormDataEntry(name, utf8Decode(content, false), null));
    }
  }
}
