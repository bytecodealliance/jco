import type { Error as IoError } from "../../types/interfaces/wasi-io-error.js";
import type { ErrorCode } from "../../types/interfaces/wasi-sockets-network.js";

const codes = new Map<string, ErrorCode>([
    ["ECONNRESET", "connection-reset"],
    ["ECONNREFUSED", "connection-refused"],
    ["ECONNABORTED", "connection-aborted"],
    ["ETIMEDOUT", "timeout"],
    ["EACCES", "access-denied"],
    ["EPERM", "access-denied"],
    ["ENETUNREACH", "remote-unreachable"],
]);

/** Downcast a WASI I/O error only when its payload carries a known socket error code. */
export function networkErrorCode(error: IoError): ErrorCode | undefined {
    const payload = "payload" in error ? error.payload : undefined;
    if (typeof payload !== "object" || payload === null || !("code" in payload)) {
        return undefined;
    }
    return typeof payload.code === "string" ? codes.get(payload.code) : undefined;
}
