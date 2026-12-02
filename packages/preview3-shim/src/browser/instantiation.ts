import { createCli, type BrowserCliConfig } from "@bytecodealliance/preview2-shim/cli";
import { InstanceShim, type ShimConfig } from "../common/instantiation.js";
import { createHostOutput, type OutputDrain } from "./cli/output.js";
import { createFilesystem, types, type BrowserFilesystemConfig } from "./filesystem.js";
import { readableFromPreview2Input } from "./streams.js";

export interface WASIShimConfig<Capability = unknown>
  extends ShimConfig<Capability>, Pick<BrowserCliConfig, "stdin" | "stdout" | "stderr"> {
  browserFilesystem?: BrowserFilesystemConfig<Capability>;
  drainStdout?: OutputDrain;
  drainStderr?: OutputDrain;
}

/** Provide independent Preview 3 CLI streams, environment and preopens to a component. */
export class WASIShim<Capability = unknown> extends InstanceShim<
  { readViaStream(): ReturnType<typeof readableFromPreview2Input<"io">> },
  ReturnType<typeof createHostOutput>,
  ReturnType<typeof createFilesystem>
> {
  constructor(config: WASIShimConfig<Capability> = {}) {
    const { stdin, stdout, stderr, drainStdout, drainStderr, browserFilesystem, sandbox } = config;
    const cli = createCli({ stdin, stdout, stderr });
    if (!browserFilesystem && Object.keys(sandbox?.preopens ?? {}).length) {
      throw new TypeError("browser preopens require a browserFilesystem adapter");
    }

    super(
      config,
      { readViaStream: () => readableFromPreview2Input(cli.stdin.getStdin(), () => "io" as const) },
      createHostOutput(cli.stdout.getStdout, () => drainStdout),
      createHostOutput(cli.stderr.getStderr, () => drainStderr),
      browserFilesystem
        ? createFilesystem({
            adapter: browserFilesystem.adapter,
            preopens: sandbox?.preopens ?? browserFilesystem.preopens,
          })
        : { types, preopens: { getDirectories: () => [] }, dispose() {} },
    );
  }
}
