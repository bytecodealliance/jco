#!/usr/bin/env node
/**
 * Download the web-platform-tests directories the WinterTC WPT runner needs, at a pinned commit.
 *
 * The GitHub codeload tarball is streamed through gunzip and a small tar reader; only entries under
 * `WPT_PATHS` are written. No git checkout is involved. The result lands in
 * `test/wintertc/wpt/.cache/`, with a `.wpt-sha` marker naming the commit and directories, so a second
 * run with the same ones is a no-op.
 *
 * Usage: `node scripts/fetch-wpt.mjs [--force]`
 */

import { Readable } from "node:stream";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The pinned web-platform-tests commit (web-platform-tests/wpt, master, 2026-12-03). */
export const WPT_SHA = "2f147eb52a5d1f098d3bcd2b3504cb3498da9e96";

/** WPT directories (relative to the repository root) to extract. */
export const WPT_PATHS = [
  "resources",
  "common",
  "interfaces",
  "encoding",
  // `base64.json`, the test vectors of `html/webappapis/atob`.
  "fetch/data-urls/resources",
  "html/webappapis/atob",
];

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = join(PACKAGE_ROOT, "test", "wintertc", "wpt", ".cache");
const MARKER = ".wpt-sha";

/** The marker's contents: changing the commit or the directories invalidates the cache. */
const MARKER_TEXT = [WPT_SHA, ...WPT_PATHS].join("\n");

/**
 * Decide whether a path inside the WPT repository is one we want.
 *
 * @param {string} path - Path relative to the WPT repository root, `/`-separated.
 * @returns {boolean} True if the path is under one of `WPT_PATHS`.
 */
function wanted(path) {
  return WPT_PATHS.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
}

/**
 * Parse the records of a pax extended header block.
 *
 * @param {Buffer} data - The header block contents.
 * @returns {Record<string, string>} The key/value records.
 */
function parsePax(data) {
  const records = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) {
      break;
    }
    const length = Number(data.subarray(offset, space).toString("utf8"));
    if (!Number.isFinite(length) || length <= 0) {
      break;
    }
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) {
      records[record.slice(0, equals)] = record.slice(equals + 1);
    }
    offset += length;
  }
  return records;
}

/**
 * Read a NUL-terminated string field from a tar header.
 *
 * @param {Buffer} header - The 512-byte header.
 * @param {number} start - Field offset.
 * @param {number} length - Field length.
 * @returns {string} The field value.
 */
function field(header, start, length) {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString("utf8");
}

/**
 * Stream a tar archive and call `onFile` for each regular file whose path passes `filter`, and
 * `onLink` for each such symbolic link.
 *
 * Supports ustar, pax (`x`/`g`) and GNU long-name (`L`) headers, which is what codeload emits.
 * Bodies of unwanted entries are skipped without buffering.
 *
 * @param {AsyncIterable<Buffer>} source - The decompressed tar stream.
 * @param {(path: string) => boolean} filter - Selects which archive paths to keep.
 * @param {(path: string, data: Buffer) => Promise<void>} onFile - Receives kept files.
 * @param {(path: string, target: string) => void} onLink - Receives kept symbolic links.
 * @returns {Promise<void>} Resolves once the archive ends.
 */
async function extractTar(source, filter, onFile, onLink) {
  let buffer = Buffer.alloc(0);
  // The entry whose body (plus padding to a 512-byte boundary) is being consumed.
  let entry = null;
  // A path (and link target) supplied by a preceding pax or GNU long-name header.
  let nextPath = null;
  let nextLink = null;

  for await (const chunk of source) {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      if (entry) {
        // Consume body and padding; keep only the body bytes of wanted entries.
        const take = Math.min(entry.remaining, buffer.length);
        const bodyLeft = Math.max(0, entry.size - entry.consumed);
        if (entry.keep && bodyLeft > 0) {
          entry.chunks.push(buffer.subarray(0, Math.min(take, bodyLeft)));
        }
        entry.consumed += take;
        entry.remaining -= take;
        buffer = buffer.subarray(take);
        if (entry.remaining > 0) {
          break;
        }

        const done = entry;
        entry = null;
        const data = done.keep ? Buffer.concat(done.chunks) : null;
        if (done.kind === "x") {
          const pax = parsePax(data);
          if (pax.path) {
            nextPath = pax.path;
          }
          if (pax.linkpath) {
            nextLink = pax.linkpath;
          }
        } else if (done.kind === "L") {
          nextPath = data.toString("utf8").replace(/\0+$/, "");
        } else if (done.kind === "file" && done.keep) {
          await onFile(done.path, data);
        }
        continue;
      }

      if (buffer.length < 512) {
        break;
      }
      const header = buffer.subarray(0, 512);
      buffer = buffer.subarray(512);
      if (header.every((byte) => byte === 0)) {
        continue;
      }

      const size = parseInt(field(header, 124, 12).trim() || "0", 8);
      const type = String.fromCharCode(header[156] || 0x30);
      const prefix = field(header, 345, 155);
      const name = field(header, 0, 100);
      const path = nextPath ?? (prefix ? `${prefix}/${name}` : name);
      const padded = size + ((512 - (size % 512)) % 512);
      if (type === "x" || type === "L" || type === "g") {
        entry = {
          path,
          size,
          consumed: 0,
          remaining: padded,
          keep: type !== "g",
          chunks: [],
          kind: type,
        };
      } else {
        const linkTarget = nextLink ?? field(header, 157, 100);
        nextPath = null;
        nextLink = null;
        if (type === "2" && filter(path)) {
          onLink(path, linkTarget);
        }
        const isFile = type === "0" || type === "\0" || type === "7";
        entry = {
          path,
          size,
          consumed: 0,
          remaining: padded,
          keep: isFile && filter(path),
          chunks: [],
          kind: isFile ? "file" : "other",
        };
      }
    }
  }
}

const ATTEMPTS = 4;

/**
 * Stream the pinned tarball and write the wanted entries under `staging`.
 *
 * @param {string} staging - Directory to extract into.
 * @returns {Promise<number>} Number of files written.
 */
async function downloadInto(staging) {
  const url = `https://codeload.github.com/web-platform-tests/wpt/tar.gz/${WPT_SHA}`;
  console.log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`WPT download failed: ${response.status} ${response.statusText}`);
  }

  // A single web-stream chain, so network and decompression errors reach the iterator.
  const tar = Readable.fromWeb(response.body.pipeThrough(new DecompressionStream("gzip")));
  const root = `wpt-${WPT_SHA}/`;
  let count = 0;
  const links = [];
  await extractTar(
    tar,
    (path) => path.startsWith(root) && wanted(path.slice(root.length)),
    async (path, data) => {
      const relative = normalize(path.slice(root.length));
      if (relative.startsWith("..") || relative.split(sep).includes("..")) {
        throw new Error(`Refusing to extract ${path}`);
      }
      const target = join(staging, relative);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
      count++;
    },
    (path, target) => {
      // Links are written into the staging directory too, so check their paths like files'.
      const relative = normalize(path.slice(root.length));
      if (relative.startsWith("..") || relative.split(sep).includes("..")) {
        throw new Error(`Refusing to extract ${path}`);
      }
      links.push([relative, target]);
    },
  );

  // Materialize symbolic links (e.g. resources/WebIDLParser.js) as copies of their targets.
  // Links to links resolve over successive passes.
  for (let pass = 0; pass < 4 && links.length > 0; pass++) {
    for (const [index, [path, target]] of [...links.entries()].reverse()) {
      const resolved = normalize(join(dirname(path), target));
      if (resolved.startsWith("..") || isAbsolute(resolved)) {
        links.splice(index, 1);
        continue;
      }
      const source = join(staging, resolved);
      if (existsSync(source) && statSync(source).isFile()) {
        await mkdir(dirname(join(staging, path)), { recursive: true });
        await copyFile(source, join(staging, path));
        links.splice(index, 1);
        count++;
      }
    }
  }
  return count;
}

/**
 * Download and extract the pinned WPT subset into the cache directory.
 *
 * @param {{ force?: boolean }} options - `force` re-downloads even if the marker matches.
 * @returns {Promise<void>} Resolves once the cache is ready.
 */
export async function fetchWpt({ force = false } = {}) {
  if (!force) {
    const current = await readFile(join(CACHE_DIR, MARKER), "utf8").catch(() => "");
    if (current.trim() === MARKER_TEXT) {
      console.log(`WPT ${WPT_SHA} already present in ${CACHE_DIR}`);
      return;
    }
  }

  // Extract into a sibling staging directory, then swap it in so an interrupted run never leaves
  // a half-populated cache behind a valid marker.
  const staging = `${CACHE_DIR}.partial`;
  let count = 0;
  for (let attempt = 1; ; attempt++) {
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    try {
      count = await downloadInto(staging);
      break;
    } catch (error) {
      if (attempt >= ATTEMPTS) {
        throw error;
      }
      console.warn(`Attempt ${attempt} failed (${error.cause?.code ?? error.message}); retrying`);
    }
  }

  await writeFile(join(staging, MARKER), `${MARKER_TEXT}\n`);
  await rm(CACHE_DIR, { recursive: true, force: true });
  await rename(staging, CACHE_DIR);
  console.log(`Extracted ${count} files into ${CACHE_DIR}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  await fetchWpt({ force: process.argv.includes("--force") });
}
