import { type BuiltinContext, type BuiltinAdapter, builtin } from "./shared.js";
import { SQLITE_WIT_REQUIREMENT } from "../node-wit.js";

export function createSqliteBuiltin({ options, stdModule }: BuiltinContext): BuiltinAdapter {
    return builtin(
        "node:sqlite",
        () => {
            const module = JSON.stringify(stdModule(options.sqliteModule, "sqlite"));
            return `export { default } from ${module}; export * from ${module};`;
        },
        () => options.withRequiredWitImports?.(SQLITE_WIT_REQUIREMENT),
    );
}
