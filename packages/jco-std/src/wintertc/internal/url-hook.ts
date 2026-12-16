/**
 * URL parsing for the Fetch-family modules (`Request`, `Response`, `fetch`).
 *
 * Parses with the WHATWG URL parser of the `jco:wintertc/url` component, the same one `URL` uses,
 * and returns only the parts those modules need.
 */
import { parse as parseRecord } from "jco:wintertc/url@0.1.0";

import { toScalarValueString } from "./utf8.js";

/** The parts of a parsed URL that the Fetch-family modules need. */
export class ParsedUrl {
  /** The serialized URL. */
  href: string;
  /** The scheme followed by `:`, lowercase, for example `"https:"`. */
  protocol: string;
  username: string;
  password: string;
  /** Host and, if present, `:port`. Empty for URLs without an authority. */
  host: string;
  /** The fragment including `#`, or `""`. */
  hash: string;

  constructor(
    href: string,
    protocol: string,
    username: string,
    password: string,
    host: string,
    hash: string,
  ) {
    this.href = href;
    this.protocol = protocol;
    this.username = username;
    this.password = password;
    this.host = host;
    this.hash = hash;
  }
}

/**
 * Parse `input` as a URL, relative to `base` if given, with the WHATWG URL parser.
 *
 * @param input - The URL string.
 * @param base - An absolute base URL, or `null`.
 * @returns The parsed URL, or `null` if `input` isn't a valid URL.
 */
export function parseUrl(input: string, base: string | null): ParsedUrl | null {
  const record = parseRecord(
    toScalarValueString(input),
    base !== null,
    base === null ? "" : toScalarValueString(base),
  );
  if (!record.ok) {
    return null;
  }
  return new ParsedUrl(
    record.href,
    record.protocol,
    record.username,
    record.password,
    record.host,
    record.hash,
  );
}
