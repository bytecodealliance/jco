import { type BuiltinContext, type BuiltinAdapter, builtin } from "./shared.js";
import { TRACE_EVENTS_WIT_REQUIREMENT } from "../node-wit.js";

export function createTraceEventsBuiltin({ options, stdModule }: BuiltinContext): BuiltinAdapter {
    return builtin(
        "node:trace_events",
        () => {
            const module = JSON.stringify(stdModule(options.traceEventsModule, "trace-events"));

            return `export { default, createTracing, getEnabledCategories } from ${module};`;
        },
        () => options.withRequiredWitImports?.(TRACE_EVENTS_WIT_REQUIREMENT),
    );
}
