/**
 * Cryptographically secure random bytes, on `wasi:random/random@0.3.0`. Used by
 * `crypto.getRandomValues()`, `crypto.randomUUID()` and the seed `crypto.subtle` sends to its
 * component.
 */
import { getRandomBytes } from "wasi:random/random@0.3.0";

/** `get-random-bytes` is asked for at most this many bytes at a time. */
const RANDOM_CHUNK = 65_536;

/**
 * Fill `bytes` with random data.
 *
 * @param bytes - The buffer to fill.
 * @throws `Error` if the host returns no bytes.
 */
export function fillRandom(bytes: Uint8Array): void {
  // `get-random-bytes` may return fewer bytes than asked for, so keep asking until full.
  let offset = 0;
  while (offset < bytes.length) {
    const wanted = Math.min(RANDOM_CHUNK, bytes.length - offset);
    const chunk = getRandomBytes(BigInt(wanted));
    if (chunk.length === 0) {
      throw new Error("wasi:random/random returned no bytes");
    }
    const taken = chunk.length > wanted ? chunk.subarray(0, wanted) : chunk;
    bytes.set(taken, offset);
    offset += taken.length;
  }
}
