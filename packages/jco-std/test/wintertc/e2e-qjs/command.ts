/**
 * Test helper for the command fixtures: builds a `wasi:cli/run@0.3.0` export from a main function.
 *
 * The process ends when `run` returns, so the main function should await its own timers and other
 * pending work; `command()` then waits for `console` output to reach the host.
 */
import { writeConsoleError } from "../../../src/wintertc/internal/console-output.js";
import { flushOutput } from "../../../src/wintertc/internal/output.js";

/** The `wasi:cli/run@0.3.0` export that `command()` builds. */
export interface CommandRun {
  /**
   * Run the program.
   *
   * @returns A promise that settles when the program is done.
   * @throws (rejects) `undefined`, the `run` result's error, when the program failed.
   */
  run(): Promise<void>;
}

/**
 * Build a `wasi:cli/run@0.3.0` export from a main function: runs it, reports an uncaught error to
 * stderr and fails the run (exit status 1), and flushes `console` output before returning, since
 * the process ends when `run` returns.
 *
 * @param main - The program.
 * @returns The object to export as `run`.
 */
export function command(main: () => Promise<void> | void): CommandRun {
  return {
    async run(): Promise<void> {
      let failed = false;
      try {
        await main();
      } catch (e) {
        failed = true;
        writeConsoleError(e);
      }
      await flushOutput();
      // `run` returns `result` with no error payload, which is returned by throwing `undefined`.
      if (failed) {
        throw undefined;
      }
    },
  };
}
