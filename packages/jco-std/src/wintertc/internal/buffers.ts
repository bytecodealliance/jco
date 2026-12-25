/**
 * WebIDL conversions of `ArrayBuffer` and `ArrayBufferView` arguments that are not `[AllowShared]`.
 */

/**
 * Throw if a view is backed by a `SharedArrayBuffer`.
 *
 * @param view - The view.
 * @param what - What the view is, for the error message.
 * @throws `TypeError` if its buffer is shared.
 */
export function rejectShared(view: ArrayBufferView, what: string): void {
  if (typeof SharedArrayBuffer !== "undefined" && view.buffer instanceof SharedArrayBuffer) {
    throw new TypeError(`${what} must not be backed by a SharedArrayBuffer`);
  }
}

/**
 * Copy the bytes of a `BufferSource`, as specs do when a method is called.
 *
 * @param source - An `ArrayBuffer` or `ArrayBufferView`; other values from untyped code throw.
 * @param what - What the bytes are, for the error message.
 * @returns A copy of the bytes.
 * @throws `TypeError` if `source` is neither, or is shared.
 */
export function copyBytes(source: unknown, what: string): Uint8Array {
  // A detached buffer has no bytes: its length reads as 0, and the copy is empty.
  if (source instanceof ArrayBuffer) {
    return source.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(source.slice(0));
  }
  if (ArrayBuffer.isView(source)) {
    rejectShared(source, what);
    if (source.byteLength === 0) {
      return new Uint8Array(0);
    }
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
  }
  throw new TypeError(`${what} is not a BufferSource`);
}
