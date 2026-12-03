/**
 * `URLPattern` (WHATWG URL Pattern standard), over the `jco:wintertc/urlpattern` component.
 *
 * Compiling and matching run in Rust (Deno's `urlpattern` crate). The class keeps its constructor
 * arguments and sends them with each match; the component caches compiled patterns. Using this module makes the component import `jco:wintertc/urlpattern@0.1.0`;
 * compose it with `wintertc-urlpattern.wasm` (see the jco book page "WinterTC APIs").
 *
 * Spec deviations:
 * - Regular expression groups (`/:id(\\d+)`) use the Rust `regex` crate's syntax and semantics,
 *   not ECMAScript's: lookahead, lookbehind and backreferences are rejected as invalid patterns,
 *   and some escapes and character classes differ. Patterns without regular expression groups
 *   behave as specified.
 * - `Symbol.toStringTag` is an accessor on the prototype, not a data property.
 */
import { compile, exec } from "jco:wintertc/urlpattern@0.1.0";
import type { ComponentResult, InitMember, Input } from "jco:wintertc/urlpattern@0.1.0";

import { toUSVString } from "./internal/utf8.js";

/** The `URLPatternInit` dictionary: a pattern, or a URL to match, by component. */
export interface URLPatternInit {
  protocol?: string;
  username?: string;
  password?: string;
  hostname?: string;
  port?: string;
  pathname?: string;
  search?: string;
  hash?: string;
  baseURL?: string;
}

/** A pattern or URL: a string, or an init dictionary. */
export type URLPatternInput = string | URLPatternInit;

/** The `URLPatternOptions` dictionary. */
export interface URLPatternOptions {
  /** Match case-insensitively. */
  ignoreCase?: boolean;
}

/** The match of one URL component. */
export interface URLPatternComponentResult {
  /** The component of the input. */
  input: string;
  /** Each named (or numbered) group's match; `undefined` for an optional group that didn't match. */
  groups: Record<string, string | undefined>;
}

/** The result of `URLPattern.exec`. */
export interface URLPatternResult {
  /** The arguments passed to `exec`: the input, then the base URL if one was given. */
  inputs: URLPatternInput[];
  protocol: URLPatternComponentResult;
  username: URLPatternComponentResult;
  password: URLPatternComponentResult;
  hostname: URLPatternComponentResult;
  port: URLPatternComponentResult;
  pathname: URLPatternComponentResult;
  search: URLPatternComponentResult;
  hash: URLPatternComponentResult;
}

/** The `URLPatternInit` members, in the lexicographic order WebIDL reads dictionary members in. */
const INIT_MEMBERS: (keyof URLPatternInit)[] = [
  "baseURL",
  "hash",
  "hostname",
  "password",
  "pathname",
  "port",
  "protocol",
  "search",
  "username",
];

/**
 * Whether a value is an ECMAScript object, functions included.
 *
 * @param value - Any value.
 * @returns `true` for objects and functions.
 */
function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * Convert a value to a `URLPatternInit` dictionary as WebIDL does: `undefined` and `null` give an
 * empty dictionary, and each present member is converted to a `USVString`.
 *
 * @param value - An object, `undefined` or `null`.
 * @returns A new dictionary holding only the present members.
 * @throws TypeError if a member can't be converted to a string.
 */
function toInit(value: object | null | undefined): URLPatternInit {
  const init: URLPatternInit = {};
  if (value === undefined || value === null) {
    return init;
  }
  for (const name of INIT_MEMBERS) {
    const member: unknown = Reflect.get(value, name);
    if (member !== undefined) {
      init[name] = toUSVString(member);
    }
  }
  return init;
}

/**
 * Convert a `(USVString or URLPatternInit)` argument as WebIDL does: objects, `undefined` and
 * `null` become dictionaries; anything else becomes a string.
 *
 * @param input - The argument.
 * @returns The converted input.
 * @throws TypeError if a value can't be converted to a string.
 */
function toPatternInput(input: unknown): URLPatternInput {
  if (input === undefined || input === null || isObject(input)) {
    return toInit(input);
  }
  return toUSVString(input);
}

/**
 * Convert a `URLPatternOptions` argument as WebIDL does.
 *
 * @param options - An object, `undefined` or `null`.
 * @returns Whether to match case-insensitively.
 */
function toIgnoreCase(options: object | null | undefined): boolean {
  if (options === undefined || options === null) {
    return false;
  }
  return Boolean(Reflect.get(options, "ignoreCase"));
}

/**
 * Build the component's input record from converted arguments.
 *
 * @param input - A string or init dictionary.
 * @param baseURL - The base URL argument, if any.
 * @returns The input to pass to the component.
 */
function toComponentInput(input: URLPatternInput, baseURL: string | undefined): Input {
  const members: InitMember[] = [];
  if (typeof input !== "string") {
    for (const name of INIT_MEMBERS) {
      const value = input[name];
      if (value !== undefined) {
        members.push({ name: name === "baseURL" ? "base-url" : name, value });
      }
    }
  }
  return {
    isInit: typeof input !== "string",
    text: typeof input === "string" ? input : "",
    members,
    hasBase: baseURL !== undefined,
    base: baseURL === undefined ? "" : baseURL,
  };
}

/**
 * Convert one component's match.
 *
 * @param result - The component's result.
 * @returns The `URLPatternComponentResult`.
 */
function toComponentResult(result: ComponentResult): URLPatternComponentResult {
  const groups: Record<string, string | undefined> = {};
  for (const group of result.groups) {
    groups[group.name] = group.matched ? group.value : undefined;
  }
  return { input: result.input, groups };
}

/** A compiled URL pattern. */
export class URLPattern {
  private readonly pattern: Input;
  private readonly ignoreCase: boolean;
  private readonly protocolPattern: string;
  private readonly usernamePattern: string;
  private readonly passwordPattern: string;
  private readonly hostnamePattern: string;
  private readonly portPattern: string;
  private readonly pathnamePattern: string;
  private readonly searchPattern: string;
  private readonly hashPattern: string;
  private readonly regExpGroups: boolean;

  /**
   * Compile a pattern.
   *
   * @param input - A pattern string, or an init dictionary of component patterns. Omitted means
   *   `{}`, which matches every URL.
   * @param baseURL - The base URL a relative pattern string resolves against.
   * @param options - The options.
   * @throws TypeError if the pattern is invalid, a relative pattern string has no base URL, or a
   *   base URL is given with an init dictionary.
   */
  constructor(input: URLPatternInput, baseURL: string, options?: URLPatternOptions);
  /**
   * Compile a pattern.
   *
   * @param input - A pattern string, or an init dictionary of component patterns. Omitted means
   *   `{}`, which matches every URL.
   * @param options - The options.
   * @throws TypeError if the pattern is invalid or a relative pattern string has no base URL.
   */
  constructor(input?: URLPatternInput, options?: URLPatternOptions);
  /**
   * Compile a pattern, resolving the WebIDL overloads: with a third argument, the second is the
   * base URL; otherwise a second argument that is an object, `undefined` or `null` is the options,
   * and anything else is the base URL. The base URL is converted to a string.
   *
   * @param input - A pattern string or init dictionary.
   * @param baseURLOrOptions - The base URL or the options.
   * @param options - The options, when a base URL is given.
   * @throws TypeError if the pattern is invalid, a relative pattern string has no base URL, or a
   *   base URL is given with an init dictionary.
   */
  constructor(
    input: URLPatternInput | undefined = undefined,
    baseURLOrOptions: string | URLPatternOptions | undefined = undefined,
    options: URLPatternOptions | undefined = undefined,
  ) {
    const second: unknown = baseURLOrOptions;
    let baseURL: string | undefined = undefined;
    let effectiveOptions: object | null | undefined = options;
    if (options === undefined && (second === undefined || second === null || isObject(second))) {
      effectiveOptions = second;
    } else {
      baseURL = toUSVString(second);
    }
    this.ignoreCase = toIgnoreCase(effectiveOptions);
    this.pattern = toComponentInput(toPatternInput(input), baseURL);

    const compiled = compile(this.pattern, this.ignoreCase);
    if (!compiled.ok) {
      throw new TypeError(`Invalid URL pattern: ${compiled.error}`);
    }
    this.protocolPattern = compiled.protocol;
    this.usernamePattern = compiled.username;
    this.passwordPattern = compiled.password;
    this.hostnamePattern = compiled.hostname;
    this.portPattern = compiled.port;
    this.pathnamePattern = compiled.pathname;
    this.searchPattern = compiled.search;
    this.hashPattern = compiled.hash;
    this.regExpGroups = compiled.hasRegexpGroups;
  }

  /**
   * Whether `input` matches the pattern.
   *
   * @param input - A URL string, or an init dictionary of URL components. Omitted means `{}`.
   * @param baseURL - The base URL a relative URL string resolves against.
   * @returns `true` on a match; `false` otherwise, including when `input` isn't a valid URL.
   * @throws TypeError if a base URL is given with an init dictionary.
   */
  test(
    input: URLPatternInput | undefined = undefined,
    baseURL: string | undefined = undefined,
  ): boolean {
    return this.exec(input, baseURL) !== null;
  }

  /**
   * Match `input` against the pattern.
   *
   * @param input - A URL string, or an init dictionary of URL components. Omitted means `{}`.
   * @param baseURL - The base URL a relative URL string resolves against.
   * @returns The match, or `null` if `input` doesn't match or isn't a valid URL.
   * @throws TypeError if a base URL is given with an init dictionary.
   */
  exec(
    input: URLPatternInput | undefined = undefined,
    baseURL: string | undefined = undefined,
  ): URLPatternResult | null {
    const target = toPatternInput(input);
    const base = baseURL === undefined ? undefined : toUSVString(baseURL);
    const match = exec(this.pattern, this.ignoreCase, toComponentInput(target, base));
    if (!match.ok) {
      throw new TypeError(match.error);
    }
    if (!match.found) {
      return null;
    }

    const inputs: URLPatternInput[] = [target];
    if (base !== undefined) {
      inputs.push(base);
    }
    return {
      inputs,
      protocol: toComponentResult(match.protocol),
      username: toComponentResult(match.username),
      password: toComponentResult(match.password),
      hostname: toComponentResult(match.hostname),
      port: toComponentResult(match.port),
      pathname: toComponentResult(match.pathname),
      search: toComponentResult(match.search),
      hash: toComponentResult(match.hash),
    };
  }

  /** The normalized protocol pattern. */
  get protocol(): string {
    return this.protocolPattern;
  }

  /** The normalized username pattern. */
  get username(): string {
    return this.usernamePattern;
  }

  /** The normalized password pattern. */
  get password(): string {
    return this.passwordPattern;
  }

  /** The normalized hostname pattern. */
  get hostname(): string {
    return this.hostnamePattern;
  }

  /** The normalized port pattern. */
  get port(): string {
    return this.portPattern;
  }

  /** The normalized pathname pattern. */
  get pathname(): string {
    return this.pathnamePattern;
  }

  /** The normalized search pattern. */
  get search(): string {
    return this.searchPattern;
  }

  /** The normalized hash pattern. */
  get hash(): string {
    return this.hashPattern;
  }

  /** Whether any component uses a regular expression group. */
  get hasRegExpGroups(): boolean {
    return this.regExpGroups;
  }

  /** `"URLPattern"`, for `Object.prototype.toString`. */
  get [Symbol.toStringTag](): string {
    return "URLPattern";
  }
}
