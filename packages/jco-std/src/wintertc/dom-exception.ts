/**
 * `DOMException` (WebIDL § 3.14.1) and its subclass `QuotaExceededError` (WebIDL § 3.14.2).
 *
 * Spec deviations:
 * - `DOMException` is a subclass of `Error`, so `stack` is present and `instanceof Error` holds, as in
 *   every engine. `name`, `message` and `code` are accessors on the prototype, as specified.
 * - No `[Serializable]` support of our own: cloning a `DOMException` is up to the engine's
 *   `structuredClone`.
 * - `Symbol.toStringTag` is an accessor on each prototype rather than a data property, and the legacy
 *   code constants are accessors on the class and its prototype. They can't be overwritten, but
 *   aren't enumerable either.
 */
import { toDictionary, toDOMString, toDouble } from "./internal/webidl.js";

/**
 * The legacy code for an error name, from the WebIDL error names table, or 0 for names without one.
 *
 * @param name - The error name.
 * @returns The legacy code.
 */
function legacyCode(name: string): number {
  switch (name) {
    case "IndexSizeError":
      return 1;
    case "HierarchyRequestError":
      return 3;
    case "WrongDocumentError":
      return 4;
    case "InvalidCharacterError":
      return 5;
    case "NoModificationAllowedError":
      return 7;
    case "NotFoundError":
      return 8;
    case "NotSupportedError":
      return 9;
    case "InUseAttributeError":
      return 10;
    case "InvalidStateError":
      return 11;
    case "SyntaxError":
      return 12;
    case "InvalidModificationError":
      return 13;
    case "NamespaceError":
      return 14;
    case "InvalidAccessError":
      return 15;
    case "TypeMismatchError":
      return 17;
    case "SecurityError":
      return 18;
    case "NetworkError":
      return 19;
    case "AbortError":
      return 20;
    case "URLMismatchError":
      return 21;
    case "QuotaExceededError":
      return 22;
    case "TimeoutError":
      return 23;
    case "InvalidNodeTypeError":
      return 24;
    case "DataCloneError":
      return 25;
    default:
      return 0;
  }
}

/** An exception with a name from the WebIDL error names table. */
export class DOMException extends Error {
  /** Legacy code 1. */
  static get INDEX_SIZE_ERR(): number {
    return 1;
  }

  /** Legacy code 2. */
  static get DOMSTRING_SIZE_ERR(): number {
    return 2;
  }

  /** Legacy code 3. */
  static get HIERARCHY_REQUEST_ERR(): number {
    return 3;
  }

  /** Legacy code 4. */
  static get WRONG_DOCUMENT_ERR(): number {
    return 4;
  }

  /** Legacy code 5. */
  static get INVALID_CHARACTER_ERR(): number {
    return 5;
  }

  /** Legacy code 6. */
  static get NO_DATA_ALLOWED_ERR(): number {
    return 6;
  }

  /** Legacy code 7. */
  static get NO_MODIFICATION_ALLOWED_ERR(): number {
    return 7;
  }

  /** Legacy code 8. */
  static get NOT_FOUND_ERR(): number {
    return 8;
  }

  /** Legacy code 9. */
  static get NOT_SUPPORTED_ERR(): number {
    return 9;
  }

  /** Legacy code 10. */
  static get INUSE_ATTRIBUTE_ERR(): number {
    return 10;
  }

  /** Legacy code 11. */
  static get INVALID_STATE_ERR(): number {
    return 11;
  }

  /** Legacy code 12. */
  static get SYNTAX_ERR(): number {
    return 12;
  }

  /** Legacy code 13. */
  static get INVALID_MODIFICATION_ERR(): number {
    return 13;
  }

  /** Legacy code 14. */
  static get NAMESPACE_ERR(): number {
    return 14;
  }

  /** Legacy code 15. */
  static get INVALID_ACCESS_ERR(): number {
    return 15;
  }

  /** Legacy code 16. */
  static get VALIDATION_ERR(): number {
    return 16;
  }

  /** Legacy code 17. */
  static get TYPE_MISMATCH_ERR(): number {
    return 17;
  }

  /** Legacy code 18. */
  static get SECURITY_ERR(): number {
    return 18;
  }

  /** Legacy code 19. */
  static get NETWORK_ERR(): number {
    return 19;
  }

  /** Legacy code 20. */
  static get ABORT_ERR(): number {
    return 20;
  }

  /** Legacy code 21. */
  static get URL_MISMATCH_ERR(): number {
    return 21;
  }

  /** Legacy code 22. */
  static get QUOTA_EXCEEDED_ERR(): number {
    return 22;
  }

  /** Legacy code 23. */
  static get TIMEOUT_ERR(): number {
    return 23;
  }

  /** Legacy code 24. */
  static get INVALID_NODE_TYPE_ERR(): number {
    return 24;
  }

  /** Legacy code 25. */
  static get DATA_CLONE_ERR(): number {
    return 25;
  }

  readonly #name: string;
  readonly #message: string;

  /**
   * Create a `DOMException`.
   *
   * @param message - The message; defaults to the empty string.
   * @param name - The error name; defaults to `"Error"`.
   */
  constructor(message: string = "", name: string = "Error") {
    // No message is passed to `Error`, so the instance gets no own `message` property and the
    // prototype accessor below is what callers see.
    super();
    this.#name = toDOMString(name);
    this.#message = toDOMString(message);
  }

  /** The error name, such as `"AbortError"`. */
  override get name(): string {
    return this.#name;
  }

  /** The message given to the constructor. */
  override get message(): string {
    return this.#message;
  }

  /** The legacy code for `name`, or 0. */
  get code(): number {
    return legacyCode(this.#name);
  }

  /** Legacy code 1. */
  get INDEX_SIZE_ERR(): number {
    return 1;
  }

  /** Legacy code 2. */
  get DOMSTRING_SIZE_ERR(): number {
    return 2;
  }

  /** Legacy code 3. */
  get HIERARCHY_REQUEST_ERR(): number {
    return 3;
  }

  /** Legacy code 4. */
  get WRONG_DOCUMENT_ERR(): number {
    return 4;
  }

  /** Legacy code 5. */
  get INVALID_CHARACTER_ERR(): number {
    return 5;
  }

  /** Legacy code 6. */
  get NO_DATA_ALLOWED_ERR(): number {
    return 6;
  }

  /** Legacy code 7. */
  get NO_MODIFICATION_ALLOWED_ERR(): number {
    return 7;
  }

  /** Legacy code 8. */
  get NOT_FOUND_ERR(): number {
    return 8;
  }

  /** Legacy code 9. */
  get NOT_SUPPORTED_ERR(): number {
    return 9;
  }

  /** Legacy code 10. */
  get INUSE_ATTRIBUTE_ERR(): number {
    return 10;
  }

  /** Legacy code 11. */
  get INVALID_STATE_ERR(): number {
    return 11;
  }

  /** Legacy code 12. */
  get SYNTAX_ERR(): number {
    return 12;
  }

  /** Legacy code 13. */
  get INVALID_MODIFICATION_ERR(): number {
    return 13;
  }

  /** Legacy code 14. */
  get NAMESPACE_ERR(): number {
    return 14;
  }

  /** Legacy code 15. */
  get INVALID_ACCESS_ERR(): number {
    return 15;
  }

  /** Legacy code 16. */
  get VALIDATION_ERR(): number {
    return 16;
  }

  /** Legacy code 17. */
  get TYPE_MISMATCH_ERR(): number {
    return 17;
  }

  /** Legacy code 18. */
  get SECURITY_ERR(): number {
    return 18;
  }

  /** Legacy code 19. */
  get NETWORK_ERR(): number {
    return 19;
  }

  /** Legacy code 20. */
  get ABORT_ERR(): number {
    return 20;
  }

  /** Legacy code 21. */
  get URL_MISMATCH_ERR(): number {
    return 21;
  }

  /** Legacy code 22. */
  get QUOTA_EXCEEDED_ERR(): number {
    return 22;
  }

  /** Legacy code 23. */
  get TIMEOUT_ERR(): number {
    return 23;
  }

  /** Legacy code 24. */
  get INVALID_NODE_TYPE_ERR(): number {
    return 24;
  }

  /** Legacy code 25. */
  get DATA_CLONE_ERR(): number {
    return 25;
  }

  /** `"DOMException"`. */
  get [Symbol.toStringTag](): string {
    return "DOMException";
  }
}

/** `QuotaExceededErrorOptions` dictionary. */
export interface QuotaExceededErrorOptions {
  quota?: number;
  requested?: number;
}

/** A `DOMException` named `"QuotaExceededError"`, optionally with the quota and amount requested. */
export class QuotaExceededError extends DOMException {
  readonly #quota: number | null;
  readonly #requested: number | null;

  /**
   * Create a `QuotaExceededError`.
   *
   * @param message - The message; defaults to the empty string.
   * @param options - `quota` and `requested`, each a finite non-negative number.
   * @throws `TypeError` if either is not finite; `RangeError` if either is negative, or `requested`
   *   is below `quota`.
   */
  constructor(message: string = "", options?: QuotaExceededErrorOptions) {
    super(message, "QuotaExceededError");
    let quota: number | null = null;
    let requested: number | null = null;
    const dictionary = toDictionary(options);
    if (dictionary !== null) {
      // Each member is read once, and both are converted before either is range checked.
      const { quota: quotaMember, requested: requestedMember } = dictionary;
      quota = quotaMember === undefined ? null : toDouble(quotaMember, "quota");
      requested = requestedMember === undefined ? null : toDouble(requestedMember, "requested");
    }
    if ((quota !== null && quota < 0) || (requested !== null && requested < 0)) {
      throw new RangeError("quota and requested must not be negative");
    }
    if (quota !== null && requested !== null && requested < quota) {
      throw new RangeError("requested must not be less than quota");
    }
    this.#quota = quota;
    this.#requested = requested;
  }

  /** The quota that was exceeded, or `null`. */
  get quota(): number | null {
    return this.#quota;
  }

  /** The amount requested, or `null`. */
  get requested(): number | null {
    return this.#requested;
  }

  /** `"QuotaExceededError"`. */
  override get [Symbol.toStringTag](): string {
    return "QuotaExceededError";
  }
}
