/**
 * `Navigator` and `navigator.userAgent` (HTML § 8.10.1.1, WinterTC § 5.2).
 *
 * Spec deviations: only `userAgent` is provided, as WinterTC requires; the other `Navigator`
 * members are browser-specific.
 */

/** The user agent string reported by this implementation. */
const USER_AGENT = "jco-std-wintertc";

/** Whether this module is creating the `navigator` instance. */
let constructing = false;

/** The `Navigator` interface, restricted to what WinterTC requires. */
export class Navigator {
  /** `"Navigator"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "Navigator";
  }

  /** Not for user code: the only instance is `navigator`. */
  constructor() {
    if (!constructing) {
      throw new TypeError("Illegal constructor");
    }
  }

  /** The user agent string. */
  get userAgent(): string {
    return USER_AGENT;
  }
}

/**
 * Create the `navigator` instance.
 *
 * @returns The instance.
 */
function createNavigator(): Navigator {
  constructing = true;
  try {
    return new Navigator();
  } finally {
    constructing = false;
  }
}

/** The `navigator` object. */
// A `Navigator` has no state, so creating it at module scope has no observable effect.
export const navigator: Navigator = /* @__PURE__ */ createNavigator();
