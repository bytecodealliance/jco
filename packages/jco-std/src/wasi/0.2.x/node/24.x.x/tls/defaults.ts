import type { TLSVersion } from "./types.js";

/** Node's initial `tls.DEFAULT_*` values, which the core fills into options left unset. */
export const TLS_DEFAULTS: {
  readonly ciphers: string;
  readonly ecdhCurve: string;
  readonly minVersion: TLSVersion;
  readonly maxVersion: TLSVersion;
} = {
  ciphers:
    "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-ECDSA-AES128-SHA256:ECDHE-ECDSA-AES256-SHA384:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA",
  ecdhCurve: "auto",
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.3",
};
