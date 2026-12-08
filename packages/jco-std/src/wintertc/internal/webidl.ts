/**
 * WebIDL conversion helpers shared by the modules that accept iterables of untyped values.
 *
 * They follow the ECMAScript and WebIDL algorithms step by step (property lookups with `Reflect`,
 * the iterator protocol called by hand), so the order of observable operations matches the spec
 * even for proxies and hand-written iterators.
 */

/**
 * Whether a value is an ECMAScript object (WebIDL "Type(V) is Object"), functions included.
 *
 * @param value - Any value.
 * @returns `true` for objects and functions.
 */
export function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * The `@@iterator` method of an object (ECMAScript `GetMethod`), bound to the object.
 *
 * @param value - The object.
 * @returns The bound method, or `undefined` if the object has none.
 * @throws TypeError if the property is neither callable nor `undefined`/`null`.
 */
export function iteratorMethod(value: object): (() => unknown) | undefined {
  const method: unknown = Reflect.get(value, Symbol.iterator);
  if (method === undefined || method === null) {
    return undefined;
  }
  if (typeof method !== "function") {
    throw new TypeError("The object's [Symbol.iterator] is not a function");
  }
  return (): unknown => Reflect.apply(method, value, []);
}

/**
 * Run an iterator method to completion and convert each value as it is produced (WebIDL "create
 * a sequence from an iterable").
 *
 * @param method - The `@@iterator` method, bound to its object.
 * @param convert - Converts one value; called before the next value is requested.
 * @returns The converted values, in order.
 * @throws TypeError if the iterator or an iteration result is not an object, or whatever
 *   `convert` throws.
 */
export function collectIterable<T>(method: () => unknown, convert: (value: unknown) => T): T[] {
  const iterator = method();
  if (!isObject(iterator)) {
    throw new TypeError("The iterator is not an object");
  }
  const next: unknown = Reflect.get(iterator, "next");
  if (typeof next !== "function") {
    throw new TypeError("The iterator's next is not a function");
  }

  const items: T[] = [];
  for (;;) {
    const result: unknown = Reflect.apply(next, iterator, []);
    if (!isObject(result)) {
      throw new TypeError("The iterator result is not an object");
    }
    if (Reflect.get(result, "done")) {
      return items;
    }
    items.push(convert(Reflect.get(result, "value")));
  }
}
