import { builtin, starReexportAdapter, type BuiltinAdapter, type BuiltinContext } from "./shared.js";

/** Evaluation operates on actual guest values and requests no host capability. */
export function createVmBuiltin({ options, stdModule }: BuiltinContext): BuiltinAdapter {
    return builtin("node:vm", () => starReexportAdapter(stdModule(options.vmModule, "vm"), "vm"));
}
