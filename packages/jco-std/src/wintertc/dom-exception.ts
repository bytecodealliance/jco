/**
 * `DOMException` (WebIDL § 3.14.1) and its subclass `QuotaExceededError` (WebIDL § 3.14.2).
 *
 * Spec deviations:
 * - `DOMException` is a subclass of `Error`, so `stack` is present and `instanceof Error` holds, as in
 *   every engine. `name`, `message` and `code` are accessors on the prototype, as specified.
 * - No `[Serializable]` support of our own: cloning a `DOMException` is up to the engine's
 *   `structuredClone`.
 * - `Symbol.toStringTag` is an accessor on each prototype rather than a data property.
 */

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
  static readonly INDEX_SIZE_ERR: number = 1;
  static readonly DOMSTRING_SIZE_ERR: number = 2;
  static readonly HIERARCHY_REQUEST_ERR: number = 3;
  static readonly WRONG_DOCUMENT_ERR: number = 4;
  static readonly INVALID_CHARACTER_ERR: number = 5;
  static readonly NO_DATA_ALLOWED_ERR: number = 6;
  static readonly NO_MODIFICATION_ALLOWED_ERR: number = 7;
  static readonly NOT_FOUND_ERR: number = 8;
  static readonly NOT_SUPPORTED_ERR: number = 9;
  static readonly INUSE_ATTRIBUTE_ERR: number = 10;
  static readonly INVALID_STATE_ERR: number = 11;
  static readonly SYNTAX_ERR: number = 12;
  static readonly INVALID_MODIFICATION_ERR: number = 13;
  static readonly NAMESPACE_ERR: number = 14;
  static readonly INVALID_ACCESS_ERR: number = 15;
  static readonly VALIDATION_ERR: number = 16;
  static readonly TYPE_MISMATCH_ERR: number = 17;
  static readonly SECURITY_ERR: number = 18;
  static readonly NETWORK_ERR: number = 19;
  static readonly ABORT_ERR: number = 20;
  static readonly URL_MISMATCH_ERR: number = 21;
  static readonly QUOTA_EXCEEDED_ERR: number = 22;
  static readonly TIMEOUT_ERR: number = 23;
  static readonly INVALID_NODE_TYPE_ERR: number = 24;
  static readonly DATA_CLONE_ERR: number = 25;

  private exceptionName: string;
  private exceptionMessage: string;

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
    this.exceptionName = String(name);
    this.exceptionMessage = String(message);
  }

  /** The error name, such as `"AbortError"`. */
  override get name(): string {
    return this.exceptionName;
  }

  /** The message given to the constructor. */
  override get message(): string {
    return this.exceptionMessage;
  }

  /** The legacy code for `name`, or 0. */
  get code(): number {
    return legacyCode(this.exceptionName);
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
  private readonly quotaValue: number | null;
  private readonly requestedValue: number | null;

  /**
   * Create a `QuotaExceededError`.
   *
   * @param message - The message; defaults to the empty string.
   * @param options - `quota` and `requested`, each a finite non-negative number.
   * @throws `RangeError` if either is negative or not finite, or `requested` is below `quota`.
   */
  constructor(message: string = "", options?: QuotaExceededErrorOptions) {
    super(message, "QuotaExceededError");
    let quota: number | null = null;
    let requested: number | null = null;
    if (options !== undefined && options !== null) {
      if (options.quota !== undefined) {
        quota = checkedAmount(options.quota, "quota");
      }
      if (options.requested !== undefined) {
        requested = checkedAmount(options.requested, "requested");
      }
    }
    if (quota !== null && requested !== null && requested < quota) {
      throw new RangeError("requested must not be less than quota");
    }
    this.quotaValue = quota;
    this.requestedValue = requested;
  }

  /** The quota that was exceeded, or `null`. */
  get quota(): number | null {
    return this.quotaValue;
  }

  /** The amount requested, or `null`. */
  get requested(): number | null {
    return this.requestedValue;
  }

  /** `"QuotaExceededError"`. */
  override get [Symbol.toStringTag](): string {
    return "QuotaExceededError";
  }
}

/**
 * Validate a `QuotaExceededErrorOptions` member.
 *
 * @param value - The value.
 * @param name - The member name, for the message.
 * @returns The value as a number.
 * @throws `RangeError` if it is negative or not finite.
 */
function checkedAmount(value: number, name: string): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new RangeError(`${name} must be a finite, non-negative number`);
  }
  return amount;
}
