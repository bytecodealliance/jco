import { starReexportAdapter, type BuiltinContext, type BuiltinAdapter, builtin } from "./shared.js";
import { V8_WIT_REQUIREMENT } from "../node-wit.js";

export function createV8Builtin({ options, stdModule }: BuiltinContext): BuiltinAdapter {
    return builtin(
        "node:v8",
        () => starReexportAdapter(stdModule(options.v8Module, "v8"), "v8"),
        () => options.withRequiredWitImports?.(V8_WIT_REQUIREMENT),
    );
}
