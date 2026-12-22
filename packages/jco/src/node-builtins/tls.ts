import {
    type BuiltinContext,
    type BuiltinAdapter,
    builtin,
    virtualBuiltin,
    composeBuiltins,
    starReexportAdapter,
    VIRTUAL_PREFIX,
} from "./shared.js";
import { TLS_WASI_TLS_WIT_REQUIREMENT, TLS_WIT_REQUIREMENT } from "../node-wit.js";
import { requireWasiPackageVersion } from "./wasi-version.js";

const TLS_EXPORTS = [
    "CLIENT_RENEG_LIMIT",
    "CLIENT_RENEG_WINDOW",
    "DEFAULT_CIPHERS",
    "DEFAULT_ECDH_CURVE",
    "DEFAULT_MIN_VERSION",
    "DEFAULT_MAX_VERSION",
    "SecureContext",
    "TLSSocket",
    "Server",
    "connect",
    "createSecureContext",
    "createServer",
    "getCiphers",
    "getCertificateCompressionAlgorithms",
    "getCACertificates",
    "setDefaultCACertificates",
    "convertALPNProtocols",
    "checkServerIdentity",
    "rootCertificates",
] as const;

/** The shared `node:tls` core over the guest's `wasi:tls` implementation of its capability. */
function wasiTlsAdapter(coreModule: string, implementationModule: string): string {
    return `
import * as client from "wasi:tls/client@0.3.0-draft";
import { connect as connectTransport } from "node:net";
import { createTls } from ${JSON.stringify(coreModule)};
import { createWasiTlsImplementation } from ${JSON.stringify(implementationModule)};
const host = createWasiTlsImplementation({ client, connectTransport });
const { api: tls, dispatch } = createTls(host);
host.attachDispatch(dispatch);
export default tls;
export const { ${TLS_EXPORTS.join(", ")} } = tls;
`;
}

export function createTlsBuiltin({ options, worldMetadata, stdModule }: BuiltinContext): BuiltinAdapter {
    if (options.nodejsTlsVia === "wasi-tls") {
        return builtin(
            "node:tls",
            () =>
                wasiTlsAdapter(
                    stdModule(options.tlsCoreModule, "tls/core"),
                    stdModule(options.tlsWasiTlsImplementationModule, "tls/impl/wasi-tls", "24.x.x", "0.3.x"),
                ),
            (specifier) => {
                // The wasi:tls client takes component-model streams, which only exist in WASI 0.3.
                if (options.wasiVersion !== "0.3.x") {
                    throw new Error(`${specifier} via wasi-tls requires a WASI 0.3 world`);
                }
                // Another 0.3 draft in the world would not be the one this client speaks. WASI 0.2's
                // wasi:tls is unrelated: node:https imports it through jco:node/tls.
                const preview3Imports = worldMetadata?.imports?.filter(({ version }) => version?.minor === 3n);
                requireWasiPackageVersion(
                    { imports: preview3Imports ?? [], exports: [] },
                    undefined,
                    `${specifier} via wasi-tls`,
                    "tls",
                    "0.3.0-draft",
                );
                options.withRequiredWitImports?.(TLS_WASI_TLS_WIT_REQUIREMENT);
            },
        );
    }
    const module = () => stdModule(options.tlsModule, "tls");
    return composeBuiltins([
        builtin(
            "node:tls",
            () => starReexportAdapter(module(), "tls"),
            () => options.withRequiredWitImports?.(TLS_WIT_REQUIREMENT),
        ),
        virtualBuiltin(
            "jco:node-tls-callbacks",
            `${VIRTUAL_PREFIX}tls-callbacks`,
            () => `export { tlsCallbacks } from ${JSON.stringify(module())};`,
        ),
    ]);
}
