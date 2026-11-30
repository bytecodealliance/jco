import { starReexportAdapter, type BuiltinContext, type BuiltinAdapter, builtin } from "./shared.js";
import { ZLIB_WIT_REQUIREMENT } from "../node-wit.js";

export function createZlibBuiltin({ options, stdModule }: BuiltinContext): BuiltinAdapter {
    return builtin(
        "node:zlib",
        () => starReexportAdapter(stdModule(options.zlibModule, "zlib"), "zlib"),
        () => options.withRequiredWitImports?.(ZLIB_WIT_REQUIREMENT),
    );
}
