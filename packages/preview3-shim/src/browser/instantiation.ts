import { createCli, type BrowserCliConfig } from "@bytecodealliance/preview2-shim/cli";
import { createHost, type HostEnvironment } from "../common/instantiation.js";
import { createHostOutput, type OutputDrain } from "./cli/output.js";
import { createFilesystem, types, type BrowserFilesystemConfig } from "./filesystem.js";
import { readableFromPreview2Input } from "./streams.js";

export interface WasiHostOptions<Capability>
  extends HostEnvironment, Pick<BrowserCliConfig, "stdin" | "stdout" | "stderr"> {
  filesystem?: BrowserFilesystemConfig<Capability>;
  drainStdout?: OutputDrain;
  drainStderr?: OutputDrain;
}

/** Create a Preview 3 host whose streams and filesystem capabilities belong to this instance. */
export function createWasiHost<Capability = unknown>(options: WasiHostOptions<Capability> = {}) {
  const { drainStdout, drainStderr } = options;
  const cli = createCli(options);
  const stdin = {
    readViaStream: () => readableFromPreview2Input(cli.stdin.getStdin(), () => "io" as const),
  };
  const filesystem = options.filesystem
    ? createFilesystem(options.filesystem)
    : { types, preopens: { getDirectories: (): [] => [] }, dispose() {} };
  return createHost(
    options,
    stdin,
    createHostOutput(cli.stdout.getStdout, () => drainStdout),
    createHostOutput(cli.stderr.getStderr, () => drainStderr),
    filesystem,
  );
}
