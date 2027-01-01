/**
 * Exceptions, and the failures the host reports.
 */
import { DOMException } from "../../dom-exception.js";

/**
 * A `DOMException` with `name`.
 *
 * @param name - The error name, such as `"DataError"`.
 * @param message - The message.
 * @returns The exception.
 */
export function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

/**
 * The interface's `error` record in a value, if it is one.
 *
 * @param value - Any value.
 * @returns The exception for the record, or `null`.
 */
function fromRecord(value: unknown): DOMException | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const name: unknown = Reflect.get(value, "name");
  const message: unknown = Reflect.get(value, "message");
  if (typeof name !== "string" || typeof message !== "string") {
    return null;
  }
  return domError(name === "" ? "OperationError" : name, message);
}

/**
 * Call a `jco:wintertc/crypto` function that returns a `result`.
 *
 * Guest toolchains hand a `result` to JavaScript in different ways: the value or a thrown `error`
 * record, the value or a thrown `Error` with the record as its `payload`, or an object with a
 * `tag` and a `val`. All three are read here.
 *
 * @param call - The call.
 * @returns The `ok` value.
 * @throws The `error` as a `DOMException`; anything else the call throws, as it is.
 */
export function host<Value>(call: () => Value): Value {
  let result: unknown;
  try {
    result = call();
  } catch (thrown) {
    const isError = thrown instanceof Error;
    const payload: unknown = isError ? Reflect.get(thrown, "payload") : thrown;
    throw fromRecord(payload) ?? thrown;
  }
  if (typeof result === "object" && result !== null) {
    const tag: unknown = Reflect.get(result, "tag");
    if (tag === "ok" || tag === "err") {
      const value: unknown = Reflect.get(result, "val");
      if (tag === "ok") {
        return value as Value;
      }
      throw fromRecord(value) ?? domError("OperationError", "the operation failed");
    }
  }
  return result as Value;
}
