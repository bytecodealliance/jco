/** A `wasi:cli/command@0.3.0` program that runs the basic checks. */
import { command } from "../command.js";
import { basicChecks } from "./checks.js";

export const run = command(basicChecks);
