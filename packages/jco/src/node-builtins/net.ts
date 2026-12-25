import { requireWasiPackageVersion } from "./wasi-version.js";
import { wasiSocketsProviderSource } from "./wasi-sockets.js";
import { type BuiltinContext, type BuiltinAdapter, builtin } from "./shared.js";
import {
    NET_POLLING_WIT_REQUIREMENT,
    NET_WASI_SOCKETS_WIT_REQUIREMENTS,
    NET_WASI_SOCKETS_0_2_10_WIT_REQUIREMENTS,
} from "../node-wit.js";

const NET_SPECIFIER = "node:net";

const NET_EXPORTS = [
    "BlockList",
    "BoundSocket",
    "Server",
    "Socket",
    "SocketAddress",
    "Stream",
    "_createServerHandle",
    "_normalizeArgs",
    "connect",
    "createConnection",
    "createServer",
    "getDefaultAutoSelectFamily",
    "getDefaultAutoSelectFamilyAttemptTimeout",
    "isIP",
    "isIPv4",
    "isIPv6",
    "setDefaultAutoSelectFamily",
    "setDefaultAutoSelectFamilyAttemptTimeout",
] as const;

function netAdapter(coreModule: string, version: string, polling: boolean): string {
    const provider = wasiSocketsProviderSource(version, { polling });
    return `
${provider.imports}
import { createNet } from ${JSON.stringify(coreModule)};
const net = createNet(${provider.value});
export default net;
export const { ${NET_EXPORTS.join(", ")} } = net;
`;
}

export function createNetBuiltin({ options, worldMetadata, stdModule }: BuiltinContext): BuiltinAdapter {
    const socketsVersion = options.wasiSocketsVersion ?? "0.2.12";
    // A blocking read or accept stops the whole component. The peer may be waiting for data that
    // the component then never sends, such as a request or a TLS record. Polling instead needs an
    // async engine and the WASI 0.3 clock, which a WASI 0.2 host does not provide.
    const polling =
        options.wasiVersion === "0.3.x" && (options.hostTaskTimers === true || options.nodejsTlsVia === "wasi-tls");
    return builtin(
        NET_SPECIFIER,
        () => netAdapter(stdModule(options.netCoreModule, "net/core", "24.x.x", "0.2.x"), socketsVersion, polling),
        () => {
            requireWasiPackageVersion(
                worldMetadata,
                options.wasiVersion,
                "node:net via wasi-sockets",
                "sockets",
                socketsVersion,
            );
            for (const requirement of socketsVersion === "0.2.12"
                ? NET_WASI_SOCKETS_WIT_REQUIREMENTS
                : NET_WASI_SOCKETS_0_2_10_WIT_REQUIREMENTS) {
                options.withRequiredWitImports?.(requirement);
            }
            if (polling) {
                options.withRequiredWitImports?.(NET_POLLING_WIT_REQUIREMENT);
            }
        },
    );
}
