#!/usr/bin/env node
/**
 * Download the web-platform-tests directories the WinterTC WPT runner needs, at a pinned commit.
 *
 * This is a shallow, sparse git checkout, so only the files under `WPT_PATHS` are downloaded, and
 * git checks them against the commit. (GitHub's tarball of the whole repository is too large to be
 * served reliably.) The result lands in `test/wintertc/wpt/.cache/`, with a `.wpt-sha` marker naming
 * the commit and directories, so a second run with the same ones is a no-op.
 *
 * Needs `git` 2.25 or later on the `PATH`.
 *
 * Usage: `node scripts/fetch-wpt.mjs [--force]`
 */

import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** The pinned web-platform-tests commit (web-platform-tests/wpt, master, 2026-12-03). */
export const WPT_SHA = "2f147eb52a5d1f098d3bcd2b3504cb3498da9e96";

/** WPT directories (relative to the repository root) to download. */
export const WPT_PATHS = [
  "resources",
  "common",
  "interfaces",
  "console",
  "dom/events",
  "dom/abort",
  "encoding",
  // `base64.json`, the test vectors of `html/webappapis/atob`.
  "fetch/data-urls/resources",
  "html/webappapis/atob",
  "html/webappapis/microtask-queuing",
  "html/webappapis/timers",
  "webmessaging",
  "hr-time",
  "WebCryptoAPI",
];

const WPT_REPOSITORY = "https://github.com/web-platform-tests/wpt.git";
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = join(PACKAGE_ROOT, "test", "wintertc", "wpt", ".cache");
const MARKER = ".wpt-sha";

/** The marker's contents: changing the commit or the directories invalidates the cache. */
const MARKER_TEXT = [WPT_SHA, ...WPT_PATHS].join("\n");

const ATTEMPTS = 4;

/**
 * Check out the wanted directories of the pinned commit into an empty directory.
 *
 * @param {string} directory - Where to check out; ends up without a `.git` directory.
 * @returns {Promise<void>} Resolves once the files are in place.
 */
async function checkoutInto(directory) {
  const git = (...args) => execFileSync("git", args, { cwd: directory, stdio: "inherit" });

  git("init", "--quiet");
  git("remote", "add", "origin", WPT_REPOSITORY);
  git("sparse-checkout", "set", "--no-cone", ...WPT_PATHS.map((path) => `/${path}/`));

  // Fetch the commit without file contents; the checkout then downloads those it needs.
  git("fetch", "--quiet", "--depth=1", "--filter=blob:none", "origin", WPT_SHA);
  git("-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD");

  await rm(join(directory, ".git"), { recursive: true, force: true });
}

/**
 * Download the pinned WPT subset into the cache directory.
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

  // Check out into a sibling staging directory, then swap it in so an interrupted run never leaves
  // a half-populated cache behind a valid marker.
  const staging = `${CACHE_DIR}.partial`;
  console.log(`Fetching ${WPT_REPOSITORY} at ${WPT_SHA}`);
  for (let attempt = 1; ; attempt++) {
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    try {
      await checkoutInto(staging);
      break;
    } catch (error) {
      if (attempt >= ATTEMPTS) {
        throw error;
      }
      console.warn(`Attempt ${attempt} failed (${error.message}); retrying`);
      await sleep(attempt * 5000);
    }
  }

  await writeFile(join(staging, MARKER), `${MARKER_TEXT}\n`);
  await rm(CACHE_DIR, { recursive: true, force: true });
  await rename(staging, CACHE_DIR);
  console.log(`WPT is ready in ${CACHE_DIR}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  await fetchWpt({ force: process.argv.includes("--force") });
}
