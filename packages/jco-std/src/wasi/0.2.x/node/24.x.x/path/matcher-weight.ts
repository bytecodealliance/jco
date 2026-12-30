import type { Minimatch } from "minimatch";

/** The limit minimatch applies to its own cache. Ordinary patterns weigh a few hundred at most. */
const MAX_CACHED_WEIGHT = 4096;

/**
 * Whether a matcher is small enough to keep in a cache.
 *
 * Braces and parent portions after a globstar multiply the rows a pattern compiles to, so a short
 * pattern can hold tens of megabytes.
 */
export function isCacheable({
  globSet,
  globParts,
}: Pick<Minimatch, "globSet" | "globParts">): boolean {
  let weight = 0;
  for (const pattern of globSet) {
    weight += pattern.length + 1;
  }
  if (weight > MAX_CACHED_WEIGHT) {
    return false;
  }
  weight = 0;
  for (const row of globParts) {
    for (const part of row) {
      weight += part.length + 1;
    }
    if (weight > MAX_CACHED_WEIGHT) {
      return false;
    }
  }
  return true;
}
