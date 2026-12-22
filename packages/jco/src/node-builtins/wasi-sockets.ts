interface WasiSocketsProviderSource {
    imports: string;
    value: string;
}

/** Waiting on a WASI 0.3 clock lets the component's other tasks run between reads. */
const POLLING_IMPORT = `
import { waitFor } from "wasi:clocks/monotonic-clock@0.3.0";`;
const POLLING_MEMBER = ", wait: milliseconds => waitFor(BigInt(milliseconds * 1_000_000))";

/** Shared Preview 2 provider source used by net, HTTP/1, HTTP/2, and HTTPS adapters. */
export function wasiSocketsProviderSource(
    version: string,
    { polling = false }: { polling?: boolean } = {},
): WasiSocketsProviderSource {
    const schedule = version === "0.2.10" ? ", schedule: task => setTimeout(task, 0)" : "";
    return {
        imports: `
import * as instanceNetwork from "wasi:sockets/instance-network@${version}";
import * as ipNameLookup from "wasi:sockets/ip-name-lookup@${version}";
import * as tcpCreateSocket from "wasi:sockets/tcp-create-socket@${version}";${polling ? POLLING_IMPORT : ""}`,
        value: `{ instanceNetwork, ipNameLookup, tcpCreateSocket, u64: value => BigInt(value)${schedule}${polling ? POLLING_MEMBER : ""} }`,
    };
}
