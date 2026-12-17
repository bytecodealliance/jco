import type { WorldMetadata, NodeWasiVersion } from "./types.js";

/** Use the world's WASI interfaces as the default when adding a missing import. */
export function usesPreview3(world: WorldMetadata): boolean {
    return [...(world?.imports ?? []), ...(world?.exports ?? [])].some(
        (iface) => iface.namespace === "wasi" && iface.version?.major === 0n && iface.version.minor === 3n,
    );
}

/** Return the exact versions a world imports, retaining prerelease tags for module specifiers. */
function wasiImportVersions(world: WorldMetadata, pkg: string, name?: string): string[] {
    return (world?.imports ?? []).flatMap((iface) => {
        const version = iface.version;
        if (
            iface.namespace !== "wasi" ||
            iface.package !== pkg ||
            (name !== undefined && iface.interface !== name) ||
            !version
        ) {
            return [];
        }
        return [`${version.major}.${version.minor}.${version.patch}${version.pre ? `-${version.pre}` : ""}`];
    });
}

/** Select versions supported by the shared P2/P3 interface adapters. */
export function providerVersions(world: WorldMetadata, pkg: string, name: string): string[] {
    return wasiImportVersions(world, pkg, name).filter(
        (version) => version.startsWith("0.2.") || version.startsWith("0.3."),
    );
}

/** Adapt the P2 and P3 environment interfaces to the path and URL factories. */
export function environmentProvider(version: string) {
    const preview3 = version.startsWith("0.3.");
    const cwd = preview3 ? "getInitialCwd as initialCwd" : "initialCwd";
    return {
        imports: `import { ${cwd}, getEnvironment } from "wasi:cli/environment@${version}";`,
        // QuickJS represents an absent option<string> as null.
        members: preview3
            ? "initialCwd: () => initialCwd() ?? undefined, getEnvironment"
            : "initialCwd, getEnvironment",
    };
}

/**
 * Rejects a world that imports `wasi:<pkg>` at another version. A transport implemented against P2
 * resources also needs that package in a P3 world; pass no target when Jco adds the import itself.
 */
export function requireWasiPackageVersion(
    world: WorldMetadata,
    target: NodeWasiVersion | undefined,
    builtin: string,
    pkg: string,
    version: string,
): void {
    const versions = wasiImportVersions(world, pkg);
    const incompatible = versions.find((declared) => declared !== version);
    if (incompatible) {
        throw new Error(
            `${builtin} requires wasi:${pkg}@${version}, but the selected WIT world imports wasi:${pkg}@${incompatible}`,
        );
    }
    if (target === "0.3.x" && !versions.length) {
        throw new Error(`${builtin} requires wasi:${pkg}@${version} in the selected WIT world`);
    }
}
