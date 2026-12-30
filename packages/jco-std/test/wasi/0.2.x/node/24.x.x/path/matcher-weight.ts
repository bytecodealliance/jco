import { Minimatch } from "minimatch";
import { describe, expect, test } from "vitest";

import { isCacheable } from "../../../../../../src/wasi/0.2.x/node/24.x.x/path/matcher-weight.js";
import { path } from "../helpers/path.js";

const OPTIONS = { optimizationLevel: 2, platform: "linux" } as const;

/** A short pattern that compiles to 257 rows */
const EXPANDING = `{${Array.from({ length: 9 }, (_, index) => `a${index}/**/../`).join("")}x,src/*.js}`;

describe.concurrent("path.matchesGlob cache", () => {
  test.each(["**/*", "src/**/*.{ts,tsx,js,jsx,mjs,cjs}", "{a,b,c}/{d,e,f}/**/*.test.ts"])(
    "keeps the matcher of %s",
    (pattern) => {
      expect(isCacheable(new Minimatch(pattern, OPTIONS))).toBe(true);
    },
  );

  test("does not keep a matcher that expands to many rows", () => {
    expect(isCacheable(new Minimatch(EXPANDING, OPTIONS))).toBe(false);
  });

  test("a pattern that is not kept still matches on every call", () => {
    const { posix } = path();
    for (let call = 0; call < 2; call++) {
      expect(posix.matchesGlob("src/a.js", EXPANDING)).toBe(true);
      expect(posix.matchesGlob("src/a.ts", EXPANDING)).toBe(false);
    }
  });
});
