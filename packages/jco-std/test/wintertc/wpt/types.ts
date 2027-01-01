/**
 * Shared types for the WinterTC WPT runner and its expectation files.
 */

/** What we expect from one WPT test file (or one `?variant` of it). */
export interface TestFileExpectation {
  /** Why the file is skipped or has failures. Required in practice whenever anything is expected to fail. */
  comment?: string;
  /**
   * Subtests expected to fail: exact names, or patterns for large groups that fail for one reason.
   * Every subtest a pattern matches has to fail, and it has to match at least one. A file-level
   * problem (a script that throws while loading, a harness error or timeout) is listed as
   * {@link HARNESS_STATUS}, which patterns never match.
   */
  expectedFailures?: (string | RegExp)[];
  /** Don't run the file at all. */
  skipAllTests?: boolean;
}

/** Expectations for one area, keyed by test path relative to the area's root (plus `?variant`). */
export type AreaExpectations = Record<string, TestFileExpectation>;

/** Pseudo subtest name standing for the file's overall harness status. */
export const HARNESS_STATUS = "[harness status]";

/** The comment that marks a file as waiting on its implementation. Update mode manages these. */
export const NOT_IMPLEMENTED = "not implemented yet";

/** One WPT area: a directory of the WPT repository and the globals its tests need. */
export interface WptArea {
  /** Area name; also the expectation file name (`expectations/<name>.ts`). */
  name: string;
  /** Root directory in the WPT repository, e.g. `fetch/api`. */
  root: string;
  /** Subdirectories of `root` to run (default: all of it). */
  include?: string[];
  /** Subdirectories of `root` not to run, such as drafts outside WinterTC's scope. */
  exclude?: string[];
  /**
   * Globals the area cannot do without. If any is missing from the adapter, update mode marks the
   * area's files {@link NOT_IMPLEMENTED}.
   */
  requires: string[];
  /**
   * The `jco:wintertc` interfaces the area needs from its host, such as `crypto`. Its component
   * then runs in Node.js with `jco run` instead of under wasmtime. In the other areas, calls to
   * these interfaces throw.
   */
  host?: string[];
  /** The area's expectations. */
  expectations: AreaExpectations;
}

/** Outcome of one subtest. */
export interface SubtestResult {
  name: string;
  status: "PASS" | "FAIL" | "TIMEOUT" | "NOTRUN" | "PRECONDITION_FAILED";
  message?: string;
}

/** Outcome of one test file run. */
export interface FileResult {
  /** Key into the area's expectations. */
  key: string;
  /** Overall harness status; anything but `OK` is reported as a failure of {@link HARNESS_STATUS}. */
  harness: "OK" | "ERROR" | "TIMEOUT" | "PRECONDITION_FAILED";
  harnessMessage?: string;
  subtests: SubtestResult[];
}
