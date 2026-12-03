/**
 * A `wasi:cli/command@0.3.0` program that logs while the component is initialized, writes a lot of
 * output, then fails: the output must all arrive, and the run must fail.
 */
import { console } from "../../../../src/wintertc/index.js";
import { command } from "../command.js";

console.log("logged during initialization");

export const run = command(() => {
  for (let i = 0; i < 2000; i++) {
    console.log(`line ${i}`);
  }
  throw new TypeError("boom");
});
