/**
 * Realm hygiene between WPT test files that share one QuickJS realm.
 *
 * A browser runs each test file in a fresh global. Inside one component every file shares the
 * realm, so before each file the runner takes a {@link RealmSnapshot} of the global object, every
 * object reachable from it in one step (constructors, namespaces such as `Math`) with their
 * `prototype` objects, and the intrinsics that have no global name (`%TypedArray%`, the iterator
 * prototypes, …). After the file, {@link RealmSnapshot.restore} deletes properties the file added,
 * puts back the ones it replaced or deleted, and resets changed prototypes. Changes it can't undo
 * (a property made non-configurable, an object made non-extensible) are reported as leaks, and the
 * runner then ends the component so the driver continues in a fresh instance.
 */

/** Built-ins captured before any test runs, since tests may patch them. */
const ownKeys = Reflect.ownKeys;
const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const defineProperty = Reflect.defineProperty;
const deleteProperty = Reflect.deleteProperty;
const getPrototypeOf = Reflect.getPrototypeOf;
const setPrototypeOf = Reflect.setPrototypeOf;
const isExtensible = Reflect.isExtensible;
const SetConstructor = Set;
const MapConstructor = Map;
const StringConstructor = String;
const sameValue = Object.is;
const apply = Reflect.apply;
const mapHas = Map.prototype.has;
const mapSet = Map.prototype.set;

/** One object's state. */
interface ObjectState {
  target: object;
  /** How leak messages name it, such as `globalThis` or `Array.prototype`. */
  label: string;
  prototype: object | null;
  extensible: boolean;
  /** Own property keys, with their descriptors at the same index. */
  keys: PropertyKey[];
  descriptors: PropertyDescriptor[];
  /** The same keys, for lookups. */
  present: Map<PropertyKey, true>;
}

/**
 * Whether a value is an object or a function.
 *
 * @param value - Any value.
 * @returns True for objects and functions.
 */
function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * Intrinsics that have no global name but that tests do patch.
 *
 * @returns The objects, each with a label for leak messages.
 */
function hiddenIntrinsics(): [string, unknown][] {
  const prototypeOf = (value: unknown): unknown =>
    isObject(value) ? getPrototypeOf(value) : undefined;
  const prototypeProperty = (value: unknown): unknown =>
    isObject(value) ? getOwnPropertyDescriptor(value, "prototype")?.value : undefined;
  const typedArray = getPrototypeOf(Uint8Array);
  const arrayIterator = getPrototypeOf([][Symbol.iterator]());
  const generator = getPrototypeOf(function* generator() {});
  const asyncGenerator = getPrototypeOf(async function* asyncGenerator() {});
  return [
    ["%TypedArray%", typedArray],
    ["%TypedArray%.prototype", prototypeProperty(typedArray)],
    ["%ArrayIteratorPrototype%", arrayIterator],
    ["%IteratorPrototype%", prototypeOf(arrayIterator)],
    ["%MapIteratorPrototype%", getPrototypeOf(new MapConstructor().entries())],
    ["%SetIteratorPrototype%", getPrototypeOf(new SetConstructor().values())],
    ["%StringIteratorPrototype%", getPrototypeOf(""[Symbol.iterator]())],
    ["%RegExpStringIteratorPrototype%", getPrototypeOf(/a/[Symbol.matchAll]("a"))],
    ["%GeneratorFunction.prototype%", generator],
    ["%GeneratorPrototype%", prototypeProperty(generator)],
    ["%AsyncGeneratorFunction.prototype%", asyncGenerator],
    ["%AsyncGeneratorPrototype%", prototypeProperty(asyncGenerator)],
    ["%AsyncIteratorPrototype%", prototypeOf(prototypeProperty(asyncGenerator))],
    ["%AsyncFunction.prototype%", getPrototypeOf(async function asyncFunction() {})],
  ];
}

/**
 * The state of the realm's shared objects at one point in time. Taking and restoring it only use
 * built-ins captured when this module loaded, and index loops rather than iterators, since the
 * test being cleaned up after may have patched any of them.
 */
export class RealmSnapshot {
  readonly #states: ObjectState[] = [];

  /** Record the current state. */
  constructor() {
    const seen = new MapConstructor<object, true>();
    const add = (value: unknown, label: string): void => {
      if (isObject(value) && !apply(mapHas, seen, [value])) {
        apply(mapSet, seen, [value, true]);
        this.#states[this.#states.length] = capture(value, label);
      }
    };
    add(globalThis, "globalThis");
    const globalKeys = ownKeys(globalThis);
    for (let i = 0; i < globalKeys.length; i++) {
      const key = globalKeys[i]!;
      const value = getOwnPropertyDescriptor(globalThis, key)?.value;
      if (!isObject(value) || value === globalThis) {
        continue;
      }
      const name = StringConstructor(key);
      add(value, name);
      if (typeof value === "function") {
        add(getOwnPropertyDescriptor(value, "prototype")?.value, `${name}.prototype`);
      }
    }
    // After the globals, so that `Object.prototype` is labelled by its name.
    let depth = 0;
    for (let proto = getPrototypeOf(globalThis); proto !== null; proto = getPrototypeOf(proto)) {
      add(proto, `the global object's prototype ${++depth}`);
    }
    const intrinsics = hiddenIntrinsics();
    for (let i = 0; i < intrinsics.length; i++) {
      add(intrinsics[i]![1], intrinsics[i]![0]);
    }
  }

  /**
   * Put every recorded object back as it was.
   *
   * @returns Descriptions of changes that could not be undone; empty if the realm is clean.
   */
  restore(): string[] {
    const leaks: string[] = [];
    const leak = (message: string): void => {
      leaks[leaks.length] = message;
    };
    for (let i = 0; i < this.#states.length; i++) {
      const state = this.#states[i]!;
      const { target, label } = state;
      const currentKeys = ownKeys(target);
      for (let k = 0; k < currentKeys.length; k++) {
        const key = currentKeys[k]!;
        if (!apply(mapHas, state.present, [key]) && !deleteProperty(target, key)) {
          leak(`could not delete ${describeKey(label, key)}`);
        }
      }
      for (let k = 0; k < state.keys.length; k++) {
        const key = state.keys[k]!;
        const descriptor = state.descriptors[k]!;
        const current = getOwnPropertyDescriptor(target, key);
        if (current !== undefined && sameDescriptor(current, descriptor)) {
          continue;
        }
        if (!defineProperty(target, key, descriptor)) {
          leak(`could not restore ${describeKey(label, key)}`);
        }
      }
      if (getPrototypeOf(target) !== state.prototype && !setPrototypeOf(target, state.prototype)) {
        leak(`could not restore the prototype of ${label}`);
      }
      if (state.extensible && !isExtensible(target)) {
        leak(`${label} was made non-extensible`);
      }
    }
    return leaks;
  }
}

/**
 * Record one object's prototype, extensibility and own property descriptors.
 *
 * @param target - The object.
 * @param label - How leak messages name it.
 * @returns Its state.
 */
function capture(target: object, label: string): ObjectState {
  const keys = ownKeys(target);
  const state: ObjectState = {
    target,
    label,
    prototype: getPrototypeOf(target),
    extensible: isExtensible(target),
    keys: [],
    descriptors: [],
    present: new MapConstructor<PropertyKey, true>(),
  };
  for (let i = 0; i < keys.length; i++) {
    const descriptor = getOwnPropertyDescriptor(target, keys[i]!);
    if (descriptor !== undefined) {
      state.keys[state.keys.length] = keys[i]!;
      state.descriptors[state.descriptors.length] = descriptor;
      apply(mapSet, state.present, [keys[i]!, true]);
    }
  }
  return state;
}

/**
 * Whether two property descriptors are the same.
 *
 * @param a - One descriptor.
 * @param b - The other.
 * @returns True if every field is identical.
 */
function sameDescriptor(a: PropertyDescriptor, b: PropertyDescriptor): boolean {
  return (
    a.configurable === b.configurable &&
    a.enumerable === b.enumerable &&
    a.writable === b.writable &&
    sameValue(a.value, b.value) &&
    a.get === b.get &&
    a.set === b.set
  );
}

/**
 * Name a property for a leak message.
 *
 * @param label - The object's label.
 * @param key - The property key.
 * @returns For example `globalThis.foo` or `Array.prototype[Symbol(Symbol.iterator)]`.
 */
function describeKey(label: string, key: PropertyKey): string {
  return typeof key === "symbol"
    ? `${label}[${StringConstructor(key)}]`
    : `${label}.${StringConstructor(key)}`;
}
