/**
 * WebIDL argument conversions the API classes and functions apply to their arguments.
 */

/**
 * Convert any value to a string as WebIDL's `DOMString` conversion does (ECMAScript `ToString`).
 *
 * @param value - Any value.
 * @returns The string.
 * @throws TypeError for a symbol, which `ToString` rejects.
 */
export function toDOMString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "symbol") {
    throw new TypeError("Cannot convert a Symbol value to a string");
  }
  return String(value);
}

/**
 * Convert any value to a number as WebIDL's `double` conversion does: `ToNumber`, rejecting values
 * that are not finite.
 *
 * @param value - Any value.
 * @param name - What the value is, for the message.
 * @returns The number.
 * @throws TypeError for a symbol, a bigint, NaN or an infinity.
 */
export function toDouble(value: unknown, name: string): number {
  // Unary plus is `ToNumber`; unlike `Number()`, it rejects bigints.
  const number = +(value as number);
  if (!Number.isFinite(number)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return number;
}

/**
 * Check an argument of a WebIDL dictionary type.
 *
 * @param value - The argument.
 * @returns The object to read members from, or `null` when omitted (`undefined` or `null`).
 * @throws TypeError if `value` is neither omitted nor an object.
 */
export function toDictionary<T extends object>(value: T | null | undefined): T | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object" && typeof value !== "function") {
    throw new TypeError("The options argument must be an object");
  }
  return value;
}

/**
 * Throw the `TypeError` WebIDL requires when an operation or constructor gets fewer
 * arguments than it has required parameters.
 *
 * @param present - `arguments.length`.
 * @param required - The number of required parameters.
 * @param context - The operation, such as `"Failed to construct 'Event'"`.
 * @throws `TypeError` if `present` is less than `required`.
 */
export function checkArgumentCount(present: number, required: number, context: string): void {
  if (present >= required) {
    return;
  }
  const noun = required === 1 ? "argument" : "arguments";
  throw new TypeError(`${context}: ${required} ${noun} required, but only ${present} present.`);
}
