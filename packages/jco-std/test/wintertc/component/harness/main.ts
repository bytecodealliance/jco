/**
 * The test component's `wasi:cli/run@0.3.0` export: runs the registered tests and writes one
 * result line per test to stdout, `RESULT_PREFIX` followed by a JSON `TestReport`, then a final
 * line `RESULT_PREFIX` followed by `{"type":"done",…}`. The run fails (exit status 1) when a test
 * or hook failed.
 */
import { StdoutLines } from "./host.js";
import { runTests } from "./vitest.js";

/** Starts every line the driver parses. */
export const RESULT_PREFIX = "##wintertc-test## ";

/** The `wasi:cli/run` interface. */
export const run: { run(): Promise<void> } = {
  async run(): Promise<void> {
    const output = new StdoutLines();
    let failed = 0;
    try {
      failed = await runTests((result) => output.write(RESULT_PREFIX + JSON.stringify(result)));
      output.write(RESULT_PREFIX + JSON.stringify({ type: "done", failed }));
    } catch (error) {
      failed++;
      output.write(
        RESULT_PREFIX +
          JSON.stringify({
            type: "crash",
            message: String(error),
            stack: (error as { stack?: unknown } | null)?.stack,
          }),
      );
    }
    // The process ends when `run` returns, so wait until the host has taken every line.
    await output.close();
    if (failed > 0) {
      // `run` returns `result` with no error payload, which componentize-qjs lowers from a thrown
      // `undefined`.
      throw undefined;
    }
  },
};
