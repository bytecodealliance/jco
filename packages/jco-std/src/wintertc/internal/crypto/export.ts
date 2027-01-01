/**
 * The checks before exporting a key, and the raw format.
 */
import { exportRaw as hostExportRaw } from "jco:wintertc/crypto@0.1.0";

import { lookupName } from "./algorithm.js";
import { domError, host } from "./errors.js";
import { rejectDerFormats } from "./import.js";
import { hostKeyOf, isCryptoKey, stateOf } from "./key.js";
import type { CryptoKey } from "./key.js";
import type { KeyFormat } from "./types.js";

/**
 * The checks the spec makes before every export.
 *
 * @param format - The format.
 * @param key - The key.
 * @throws `NotSupportedError`, `InvalidAccessError` or `TypeError` when the export isn't possible.
 */
export function checkExport(format: KeyFormat, key: CryptoKey): void {
  if (!isCryptoKey(key)) {
    throw new TypeError("key is not a CryptoKey");
  }
  const state = stateOf(key);
  if (lookupName("exportKey", state.algorithm.name) === null) {
    throw domError("NotSupportedError", `${state.algorithm.name} keys cannot be exported`);
  }
  if (!state.extractable) {
    throw domError("InvalidAccessError", "Key is not extractable");
  }
  rejectDerFormats(format);
}

/**
 * The raw export of a key.
 *
 * @param key - The key.
 * @returns The bytes.
 */
export function exportRaw(key: CryptoKey): Uint8Array {
  if (stateOf(key).type === "private") {
    throw domError("InvalidAccessError", "Private keys cannot be exported as raw");
  }
  const hostKey = hostKeyOf(key);
  return host(() => hostExportRaw(hostKey));
}
