import { providerVersions } from "./wasi-version.js";
import { type BuiltinContext, type BuiltinAdapter, builtin, starReexportAdapter } from "./shared.js";
import { RANDOM_WIT_REQUIREMENT, RANDOM_P3_WIT_REQUIREMENT, CRYPTO_KDF_WIT_REQUIREMENT } from "../node-wit.js";

export function createCryptoBuiltin({ options, worldMetadata, stdModule }: BuiltinContext): BuiltinAdapter {
    const versions = providerVersions(worldMetadata, "random", "random");
    const requirement = options.wasiVersion === "0.3.x" ? RANDOM_P3_WIT_REQUIREMENT : RANDOM_WIT_REQUIREMENT;
    const randomImport = versions.length ? `wasi:random/random@${versions[0]}` : requirement.witImport;
    // QuickJS uses its legacy number binding for P2 randomness and a WIT u64 for P3.
    const provider = randomImport.startsWith("wasi:random/random@0.3.")
        ? "getRandomBytes"
        : "length => getRandomBytes(Number(length))";
    return builtin(
        "node:crypto",
        () =>
            (options.nodejsCryptoVia === "direct"
                ? `import * as kdfHost from "jco:node/crypto-kdf@0.1.0";
import { setDerivationHost } from ${JSON.stringify(stdModule(undefined, "crypto/kdf-host"))};
setDerivationHost(kdfHost);
`
                : "") +
            (options.hostTaskTimers
                ? `
import { getRandomBytes } from ${JSON.stringify(randomImport)};
import { createRandomCrypto } from ${JSON.stringify(stdModule(undefined, "crypto/random"))};
globalThis.crypto ??= createRandomCrypto(${provider});
`
                : "") +
            starReexportAdapter(stdModule(options.cryptoModule, "crypto"), "implementation"),
        () => {
            if (options.hostTaskTimers) {
                if (versions.length > 1) {
                    throw new Error("node:crypto cannot select among multiple wasi:random/random versions");
                }
                if (!versions.length) {
                    options.withRequiredWitImports?.(requirement);
                }
            }
            if (options.nodejsCryptoVia === "direct") {
                options.withRequiredWitImports?.(CRYPTO_KDF_WIT_REQUIREMENT);
            }
        },
    );
}
