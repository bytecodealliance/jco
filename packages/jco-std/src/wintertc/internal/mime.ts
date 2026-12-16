/**
 * MIME type parsing and serialization (WHATWG MIME Sniffing standard), and Fetch's "extract a MIME
 * type" from a `Content-Type` header value. Used by `Body` and multipart parsing.
 */
import { isHttpToken, isHttpWhitespace } from "../headers.js";

/** A parsed MIME type: lowercase type and subtype, and parameters in insertion order. */
export class MimeType {
  type: string;
  subtype: string;
  /** Lowercase parameter names, parallel to {@link MimeType.parameterValues}. */
  parameterNames: string[] = [];
  parameterValues: string[] = [];

  constructor(type: string, subtype: string) {
    this.type = type;
    this.subtype = subtype;
  }

  /** The essence, `type/subtype`. */
  get essence(): string {
    return this.type + "/" + this.subtype;
  }

  /**
   * A parameter's value.
   *
   * @param name - The lowercase parameter name.
   * @returns The value, or `null` if absent.
   */
  parameter(name: string): string | null {
    const index = this.parameterNames.indexOf(name);
    return index < 0 ? null : (this.parameterValues[index] ?? null);
  }
}

/**
 * Whether `code` may appear in a quoted-string token (tab, 0x20–0x7E, 0x80–0xFF).
 *
 * @param code - A UTF-16 code unit.
 * @returns `true` if allowed.
 */
function isQuotedStringCode(code: number): boolean {
  return code === 0x09 || (code >= 0x20 && code <= 0x7e) || (code >= 0x80 && code <= 0xff);
}

/**
 * Collect an HTTP quoted string starting at `position`, which must be a `"`.
 *
 * @param input - The string.
 * @param start - Index of the opening quote.
 * @param out - Receives the unescaped value in `out[0]`.
 * @returns The index after the closing quote (or the end of input).
 */
function collectQuoted(input: string, start: number, out: string[]): number {
  let value = "";
  let position = start + 1;
  while (position < input.length) {
    const char = input.charAt(position);
    if (char === '"') {
      position++;
      break;
    }
    if (char === "\\") {
      position++;
      if (position >= input.length) {
        value += "\\";
        break;
      }
      value += input.charAt(position);
      position++;
      continue;
    }
    value += char;
    position++;
  }
  out[0] = value;
  return position;
}

/**
 * Trim HTTP whitespace from both ends.
 *
 * @param input - The string.
 * @returns The trimmed string.
 */
function trim(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && isHttpWhitespace(input.charCodeAt(start))) {
    start++;
  }
  while (end > start && isHttpWhitespace(input.charCodeAt(end - 1))) {
    end--;
  }
  return input.substring(start, end);
}

/**
 * Parse a MIME type.
 *
 * @param input - The string, for example `text/html; charset=utf-8`.
 * @returns The MIME type, or `null` on failure.
 */
export function parseMimeType(input: string): MimeType | null {
  const text = trim(input);
  const slash = text.indexOf("/");
  if (slash < 0) {
    return null;
  }
  const type = text.substring(0, slash);
  if (!isHttpToken(type)) {
    return null;
  }

  let position = text.indexOf(";", slash + 1);
  if (position < 0) {
    position = text.length;
  }
  const subtype = trim(text.substring(slash + 1, position));
  if (!isHttpToken(subtype)) {
    return null;
  }

  const mime = new MimeType(type.toLowerCase(), subtype.toLowerCase());

  // Parameters: `;` name `=` (token | quoted-string), with invalid ones skipped.
  while (position < text.length) {
    position++;
    while (position < text.length && isHttpWhitespace(text.charCodeAt(position))) {
      position++;
    }

    let nameEnd = position;
    while (nameEnd < text.length && text.charAt(nameEnd) !== ";" && text.charAt(nameEnd) !== "=") {
      nameEnd++;
    }
    const name = text.substring(position, nameEnd).toLowerCase();
    position = nameEnd;
    if (position < text.length && text.charAt(position) === ";") {
      continue;
    }
    if (position >= text.length) {
      break;
    }
    position++;

    let value: string;
    if (position < text.length && text.charAt(position) === '"') {
      const out = [""];
      position = collectQuoted(text, position, out);
      value = out[0] ?? "";
      while (position < text.length && text.charAt(position) !== ";") {
        position++;
      }
    } else {
      let valueEnd = text.indexOf(";", position);
      if (valueEnd < 0) {
        valueEnd = text.length;
      }
      value = trim(text.substring(position, valueEnd));
      position = valueEnd;
      if (value === "") {
        continue;
      }
    }

    let validValue = true;
    for (let i = 0; i < value.length; i++) {
      if (!isQuotedStringCode(value.charCodeAt(i))) {
        validValue = false;
      }
    }
    if (name !== "" && isHttpToken(name) && validValue && mime.parameterNames.indexOf(name) < 0) {
      mime.parameterNames.push(name);
      mime.parameterValues.push(value);
    }
  }
  return mime;
}

/**
 * Serialize a MIME type.
 *
 * @param mime - The MIME type.
 * @returns The serialization, quoting parameter values that aren't tokens.
 */
export function serializeMimeType(mime: MimeType): string {
  let out = mime.essence;
  for (let i = 0; i < mime.parameterNames.length; i++) {
    let value = mime.parameterValues[i] ?? "";
    if (value === "" || !isHttpToken(value)) {
      let quoted = '"';
      for (let j = 0; j < value.length; j++) {
        const char = value.charAt(j);
        if (char === '"' || char === "\\") {
          quoted += "\\";
        }
        quoted += char;
      }
      value = quoted + '"';
    }
    out += ";" + (mime.parameterNames[i] ?? "") + "=" + value;
  }
  return out;
}

/**
 * Split a combined header value on commas outside quoted strings ("get, decode, and split").
 *
 * @param value - The combined value.
 * @returns The trimmed parts.
 */
function splitHeaderValue(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let position = 0;
  while (position < value.length) {
    const char = value.charAt(position);
    if (char === '"') {
      const out = [""];
      const end = collectQuoted(value, position, out);
      current += value.substring(position, end);
      position = end;
    } else if (char === ",") {
      parts.push(trim(current));
      current = "";
      position++;
    } else {
      current += char;
      position++;
    }
  }
  parts.push(trim(current));
  return parts;
}

/**
 * Fetch's "extract a MIME type" from a combined `Content-Type` value.
 *
 * @param contentType - The combined header value, or `null` if absent.
 * @returns The MIME type, or `null` on failure.
 */
export function extractMimeType(contentType: string | null): MimeType | null {
  if (contentType === null) {
    return null;
  }
  let charset: string | null = null;
  let essence: string | null = null;
  let mime: MimeType | null = null;

  for (const part of splitHeaderValue(contentType)) {
    const parsed = parseMimeType(part);
    if (parsed === null || parsed.essence === "*/*") {
      continue;
    }
    mime = parsed;
    if (parsed.essence !== essence) {
      charset = parsed.parameter("charset");
      essence = parsed.essence;
    } else if (parsed.parameter("charset") === null && charset !== null) {
      // Same essence as before: inherit the earlier charset.
      parsed.parameterNames.push("charset");
      parsed.parameterValues.push(charset);
    }
  }
  return mime;
}
