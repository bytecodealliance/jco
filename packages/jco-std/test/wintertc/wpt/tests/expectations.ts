/**
 * Tests for how the WPT runner compares results with expectations and regenerates them.
 */
import { describe, expect, test } from "vitest";

import { AREAS } from "../areas.js";
import { compare, regenerate, renderExpectations } from "../run.js";
import { HARNESS_STATUS, type FileResult } from "../types.js";

/**
 * A result with the given subtests.
 *
 * @param failed - Names of failing subtests.
 * @param passed - Names of passing subtests.
 * @param harness - The harness status.
 * @returns The result.
 */
function resultOf(
  failed: string[],
  passed: string[],
  harness: FileResult["harness"] = "OK",
): FileResult {
  return {
    key: "a.any.js",
    harness,
    subtests: [
      ...failed.map((name) => ({ name, status: "FAIL" as const })),
      ...passed.map((name) => ({ name, status: "PASS" as const })),
    ],
  };
}

const NO_MISMATCH = { unexpectedFailures: [], unexpectedPasses: [] };

describe.concurrent("WPT expectations", () => {
  const result = resultOf(["ECDH 1", "ECDH 2", "other"], ["HMAC"]);

  test("patterns and names cover failures", () => {
    expect(compare(result, { expectedFailures: [/ECDH/g, "other"] })).toEqual(NO_MISMATCH);
  });

  test("a failure that nothing covers is unexpected", () => {
    expect(compare(result, { expectedFailures: [/ECDH/] })).toEqual({
      unexpectedFailures: ["other"],
      unexpectedPasses: [],
    });
  });

  test("a passing subtest that a pattern matches is unexpected", () => {
    expect(compare(result, { expectedFailures: [/./] })).toEqual({
      unexpectedFailures: [],
      unexpectedPasses: ["HMAC"],
    });
  });

  test("names and patterns that match nothing are reported", () => {
    expect(compare(result, { expectedFailures: [/ECDH/, "other", "gone", /RSA/] })).toEqual({
      unexpectedFailures: [],
      unexpectedPasses: ["gone", "/RSA/"],
    });
  });

  test("patterns don't cover a bad harness status", () => {
    const timedOut = resultOf(["ECDH 1"], [], "TIMEOUT");
    expect(compare(timedOut, { expectedFailures: [/./] })).toEqual({
      unexpectedFailures: [HARNESS_STATUS],
      unexpectedPasses: [],
    });
    expect(compare(timedOut, { expectedFailures: [/./, HARNESS_STATUS] })).toEqual(NO_MISMATCH);
  });

  test("regenerating keeps the patterns that hold", () => {
    const previous = { comment: "why", expectedFailures: [/ECDH/, /RSA/, /other|HMAC/, "gone"] };
    expect(regenerate(previous, result, true)).toEqual({
      comment: "why",
      expectedFailures: [/ECDH/, "other"],
    });
  });

  test("patterns are rendered as literals", () => {
    const source = renderExpectations(AREAS[0]!, {
      "a.any.js": { comment: "why", expectedFailures: [/a\/"b"/i, 'c"d'] },
    });
    expect(source).toContain('expectedFailures: [\n      /a\\/"b"/i,\n      "c\\"d",\n    ],');
  });
});
