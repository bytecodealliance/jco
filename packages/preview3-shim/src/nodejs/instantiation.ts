import process from "node:process";
import { Readable, type Writable } from "node:stream";
import { InstanceShim, type ShimConfig } from "../common/instantiation.js";
import { createInput, createOutput } from "./cli.js";
import { createFilesystem, type NodeFilesystemOptions } from "./filesystem.js";

export interface WASIShimConfig extends ShimConfig<string> {
  /** Options of the filesystem that serves `sandbox.preopens`. */
  nodeFilesystem?: NodeFilesystemOptions;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
}

/** Provide independent Preview 3 CLI streams, environment and preopens to a component. */
export class WASIShim extends InstanceShim<
  ReturnType<typeof createInput>,
  ReturnType<typeof createOutput>,
  ReturnType<typeof createFilesystem>
> {
  constructor(config: WASIShimConfig = {}) {
    const { stdin = Readable.from([]), stdout = process.stdout, stderr = process.stderr } = config;
    super(
      config,
      createInput(() => stdin),
      createOutput("stdout", () => stdout),
      createOutput("stderr", () => stderr),
      createFilesystem(config.sandbox?.preopens ?? {}, config.nodeFilesystem),
    );
  }
}
