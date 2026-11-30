import { type BuiltinContext, type BuiltinAdapter, builtin, composeBuiltins } from "./shared.js";
import { requireWasiFilesystem } from "./vfs.js";
import { FS_WIT_REQUIREMENT, PATH_WIT_REQUIREMENT } from "../node-wit.js";

const FS_SPECIFIERS = new Set(["node:fs", "node:fs/promises"]);

/** Source of the `node:fs` and `node:fs/promises` ESM facades. */
function fsAdapter(specifier: string, fsModule: string, fsPromisesModule: string): string {
    const module = specifier === "node:fs" ? fsModule : fsPromisesModule;
    return `
import fs from ${JSON.stringify(module)};
export * from ${JSON.stringify(module)};
export default fs;
`;
}

export function createFsBuiltin(context: BuiltinContext): BuiltinAdapter {
    const { options, stdModule } = context;
    const wasi = options.nodejsVfsVia === "wasi-filesystem";
    const facade = builtin(
        FS_SPECIFIERS,
        (specifier) =>
            fsAdapter(specifier, stdModule(options.fsModule, "fs"), stdModule(options.fsPromisesModule, "fs/promises")),
        (specifier) => {
            if (wasi) {
                requireWasiFilesystem(context, specifier);
            } else {
                options.withRequiredWitImports?.(FS_WIT_REQUIREMENT);
            }
        },
    );
    if (!wasi) {
        return facade;
    }

    const host = builtin(
        "@bytecodealliance/jco-std/wasi/0.2.x/node/24.x.x/fs/host-imports",
        () => {
            const implementation = stdModule(
                options.vfsWasiFilesystemImplementationModule,
                "vfs/impl/wasi-filesystem",
                "26.x.x",
                "0.2.x",
            );
            return `
import * as preopens from "wasi:filesystem/preopens@0.2.12";
import { initialCwd } from "wasi:cli/environment@0.2.12";
import { createWasiFsHost } from ${JSON.stringify(implementation)};
export default createWasiFsHost(preopens, initialCwd);
`;
        },
        () => options.withRequiredWitImports?.({ ...PATH_WIT_REQUIREMENT, nodeSpecifier: "node:fs" }),
    );
    return composeBuiltins([facade, host]);
}
