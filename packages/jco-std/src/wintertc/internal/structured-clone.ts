/**
 * The engine's `structuredClone`, used by `MessagePort.postMessage()` and to transfer array
 * buffers in streams.
 *
 * WinterTC can't implement structured cloning in JavaScript (detaching an `ArrayBuffer` and
 * copying engine-internal objects need the engine), so this is the one place the APIs read a
 * global the engine may provide. componentize-qjs has none.
 */

/** The engine's `structuredClone`. */
export type StructuredCloneFunction = <T>(value: T, options: { transfer: ArrayBuffer[] }) => T;

/**
 * The engine's global `structuredClone`, if it has one.
 *
 * @returns The function, or `null` when the engine has none.
 */
export function engineStructuredClone(): StructuredCloneFunction | null {
  const clone: unknown = (globalThis as { structuredClone?: unknown }).structuredClone;
  return typeof clone === "function" ? (clone as StructuredCloneFunction) : null;
}
