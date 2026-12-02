import process from "node:process";
import { Readable, type Writable } from "node:stream";
import { createHost, type HostEnvironment } from "../common/instantiation.js";
import { createInput, createOutput } from "./cli.js";
import { createFilesystem } from "./filesystem.js";

export interface WasiHostOptions extends HostEnvironment {
  preopens?: Readonly<Record<string, string>>;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
}

/** Create independent Preview 3 CLI streams, environment and preopens for a component factory. */
export function createWasiHost(options: WasiHostOptions = {}) {
  const { stdin = Readable.from([]), stdout = process.stdout, stderr = process.stderr } = options;
  return createHost(
    options,
    createInput(() => stdin),
    createOutput("stdout", () => stdout),
    createOutput("stderr", () => stderr),
    createFilesystem(options.preopens ?? {}),
  );
}
