import { WASIShim, type WASIShimConfig } from "@bytecodealliance/preview3-shim/instantiation";
import { cli } from "@bytecodealliance/preview3-shim";
import { _flush, _shutdown, stdout, stderr } from "@bytecodealliance/preview3-shim/cli";
import {
  createFilesystem,
  type NodeFilesystemOptions,
} from "@bytecodealliance/preview3-shim/filesystem";

const PENDING: Promise<void>[] = [
  cli._flush(),
  cli._shutdown(),
  _flush(),
  _shutdown(),
  stdout._flush(),
  stdout._shutdown(),
  stderr._flush(),
  stderr._shutdown(),
];
void PENDING;

const filesystemOptions: NodeFilesystemOptions = { enableMutateDirectory: true };
createFilesystem({ "/data": "/tmp/data" }, filesystemOptions).preopens.getDirectories();

const config: WASIShimConfig = {
  sandbox: { args: ["run"], preopens: { "/data": "/tmp/data" } },
  nodeFilesystem: filesystemOptions,
};
const shim = new WASIShim(config);
const imports = shim.getImportObject({ asVersion: "0.3.0" });
imports["wasi:filesystem/preopens@0.3.0"].getDirectories();
imports["wasi:cli/environment@0.3.0"].getArguments() satisfies string[];
// @ts-expect-error Versioned imports require the suffix.
imports["wasi:cli/environment"];
