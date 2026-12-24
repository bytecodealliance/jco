// WPT expectations for WebCryptoAPI.
// Regenerate with `WPT_UPDATE=1 pnpm run test:wintertc`; see test/wintertc/wpt/areas.ts.
import type { AreaExpectations } from "../types.js";

export default {
  "crypto_key_cached_slots.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "CryptoKey.algorithm getter returns cached object",
      "CryptoKey.usages getter returns cached object",
    ],
  },
  "derive_bits_keys/cfrg_curves_bits_curve25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/all-zero value/, "setup - define tests"],
  },
  "derive_bits_keys/cfrg_curves_keys_curve25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/all-zero value/, "setup - define tests"],
  },
  "derive_bits_keys/derive_key_and_encrypt.https.any.js": {},
  "derive_bits_keys/derived_bits_length.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/^(ECDH|X25519) /],
  },
  "derive_bits_keys/ecdh_bits.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: ["setup - define tests"],
  },
  "derive_bits_keys/ecdh_keys.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: ["setup - define tests"],
  },
  "derive_bits_keys/hkdf.https.any.js?1-1000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/hkdf.https.any.js?1001-2000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/hkdf.https.any.js?2001-3000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/hkdf.https.any.js?3001-last": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?1-1000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?1001-2000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?2001-3000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?3001-4000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?4001-5000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?5001-6000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?6001-7000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?7001-8000": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "derive_bits_keys/pbkdf2.https.any.js?8001-last": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /AES-(CBC|CTR|KW)(?!.*(bad hash name|PBKDF2, with|HKDF, with))/,
      /wrong \(ECDH\) key/,
    ],
  },
  "digest/digest.https.any.js": {},
  "encrypt_decrypt/aes_cbc.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/^import(Vector)?Keys? step/],
  },
  "encrypt_decrypt/aes_cbc_invalid_length.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "encrypt_decrypt/aes_ctr.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/^import(Vector)?Keys? step/],
  },
  "encrypt_decrypt/aes_gcm.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/mismatched key and algorithm$/],
  },
  "encrypt_decrypt/aes_gcm_256_iv.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/mismatched key and algorithm$/],
  },
  "encrypt_decrypt/rsa_oaep.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/^import(Vector)?Keys? step/],
  },
  "export-key-error-order.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "wrapKey() with a HKDF key throws NotSupportedError",
      "wrapKey() with a PBKDF2 key throws NotSupportedError",
      "exportKey() with a non-extractable AES-CBC key throws InvalidAccessError",
      "wrapKey() with a non-extractable AES-CBC key throws InvalidAccessError",
    ],
  },
  "generateKey/failures_AES-CBC.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/failures_AES-CTR.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/failures_AES-GCM.https.any.js": {},
  "generateKey/failures_AES-KW.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/failures_ECDH.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/P-(256|384|521)/],
  },
  "generateKey/failures_ECDSA.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "Empty usages: generateKey({name: ECDSA, namedCurve: P-521}, false, [])",
      "Empty usages: generateKey({name: ECDSA, namedCurve: P-521}, true, [])",
    ],
  },
  "generateKey/failures_Ed25519.https.any.js": {},
  "generateKey/failures_HMAC.https.any.js": {},
  "generateKey/failures_RSA-OAEP.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/failures_RSA-PSS.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/failures_RSASSA-PKCS1-v1_5.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/failures_X25519.https.any.js": {},
  "generateKey/failures_bad_algorithm.https.any.js": {},
  "generateKey/successes_AES-CBC.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_AES-CTR.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_AES-GCM.https.any.js": {},
  "generateKey/successes_AES-KW.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_ECDH.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_ECDSA.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/P-521/, /\)$/],
  },
  "generateKey/successes_Ed25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/./],
  },
  "generateKey/successes_HMAC.https.any.js": {},
  "generateKey/successes_RSA-OAEP.https.any.js?1-10": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?101-110": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?11-20": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?111-120": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?121-130": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?131-140": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?141-150": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?151-last": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?21-30": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?31-40": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?41-50": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?51-60": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?61-70": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?71-80": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?81-90": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-OAEP.https.any.js?91-100": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-PSS.https.any.js?1-10": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-PSS.https.any.js?11-20": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-PSS.https.any.js?21-30": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSA-PSS.https.any.js?31-last": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSASSA-PKCS1-v1_5.https.any.js?1-10": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSASSA-PKCS1-v1_5.https.any.js?11-20": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSASSA-PKCS1-v1_5.https.any.js?21-30": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_RSASSA-PKCS1-v1_5.https.any.js?31-last": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "generateKey/successes_X25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/./],
  },
  "getRandomValues.any.js": {},
  "historical.any.js": {
    comment: "no secure-context distinction outside browsers",
    expectedFailures: [
      "Non-secure context window does not have access to crypto.subtle",
      "Non-secure context window does not have access to SubtleCrypto",
      "Non-secure context window does not have access to CryptoKey",
    ],
  },
  "idlharness.https.any.js": {
    comment:
      "runner: the IDL files are loaded through fetch(), which needs Response, not implemented yet",
    expectedFailures: ["idl_test setup"],
  },
  "import_export/crashtests/importKey-unsettled-promise.https.any.js": {},
  "import_export/ec_importKey.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/ECDH/, /P-521/, /spki|pkcs8/i],
  },
  "import_export/ec_importKey_failures_ECDH.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/448|ECDH/],
  },
  "import_export/ec_importKey_failures_ECDSA.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /^(Bad key length|Empty usages).*(spki|pkcs8|P-521)/,
      /^Missing JWK 'x' .*P-521/,
    ],
  },
  "import_export/jwk_key_ops_duplicates.https.any.js": {},
  "import_export/okp_fixed_length.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/./],
  },
  "import_export/okp_importKey_Ed25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/spki|pkcs8/i],
  },
  "import_export/okp_importKey_X25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/spki|pkcs8/i],
  },
  "import_export/okp_importKey_failures_Ed25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/^(Bad key length|Empty usages).*(spki|pkcs8)/],
  },
  "import_export/okp_importKey_failures_X25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/^(Bad key length|Empty usages).*(spki|pkcs8)/],
  },
  "import_export/okp_malformed_asn1.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/./],
  },
  "import_export/rsa_importKey.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "import_export/symmetric_importKey.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/AES-(CBC|CTR|KW)/],
  },
  "normalize-algorithm-name.https.any.js": {},
  "randomUUID.https.any.js": {},
  "secure-curves/derive_bits_keys/cfrg_curves_bits_curve448.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/all-zero value/, "setup - define tests"],
  },
  "secure-curves/derive_bits_keys/cfrg_curves_keys_curve448.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      /all-zero value/,
      "setup - define tests",
      "Key derivation using a X448 generated keys.",
    ],
  },
  "secure-curves/generateKey/failures_Ed448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "secure-curves/generateKey/failures_X448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "secure-curves/generateKey/successes_Ed448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "secure-curves/generateKey/successes_X448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "secure-curves/idlharness.https.any.js": {
    comment:
      "runner: the IDL files are loaded through fetch(), which needs Response, not implemented yet",
    expectedFailures: ["idl_test setup"],
  },
  "secure-curves/import_export/okp_importKey_Ed448.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "secure-curves/import_export/okp_importKey_X448.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "secure-curves/import_export/okp_importKey_failures_Ed448.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/448|ECDH/],
  },
  "secure-curves/import_export/okp_importKey_failures_X448.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/448|ECDH/],
  },
  "secure-curves/serialization/ed448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: ["serialization test Ed448", "serialization test {name: Ed448}"],
  },
  "secure-curves/serialization/x448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: ["serialization test X448", "serialization test {name: X448}"],
  },
  "secure-curves/sign_verify/eddsa_curve448.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "serialization/aes-cbc.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {length: 128, name: AES-CBC}",
      "serialization test {length: 192, name: AES-CBC}",
      "serialization test {length: 256, name: AES-CBC}",
    ],
  },
  "serialization/aes-ctr.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {length: 128, name: AES-CTR}",
      "serialization test {length: 192, name: AES-CTR}",
      "serialization test {length: 256, name: AES-CTR}",
    ],
  },
  "serialization/aes-gcm.https.any.js": {
    comment: "engine: componentize-qjs has no structuredClone, which the test calls directly",
    expectedFailures: [
      "serialization test {length: 128, name: AES-GCM}",
      "serialization test {length: 192, name: AES-GCM}",
      "serialization test {length: 256, name: AES-GCM}",
    ],
  },
  "serialization/aes-kw.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {length: 128, name: AES-KW}",
      "serialization test {length: 192, name: AES-KW}",
      "serialization test {length: 256, name: AES-KW}",
    ],
  },
  "serialization/ecdh.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {name: ECDH, namedCurve: P-256}",
      "serialization test {name: ECDH, namedCurve: P-384}",
      "serialization test {name: ECDH, namedCurve: P-521}",
    ],
  },
  "serialization/ecdsa.https.any.js": {
    comment:
      "spki/pkcs8 formats are not implemented; algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {name: ECDSA, namedCurve: P-256}",
      "serialization test {name: ECDSA, namedCurve: P-384}",
      "serialization test {name: ECDSA, namedCurve: P-521}",
    ],
  },
  "serialization/ed25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: ["serialization test Ed25519", "serialization test {name: Ed25519}"],
  },
  "serialization/hmac.https.any.js": {
    comment: "engine: componentize-qjs has no structuredClone, which the test calls directly",
    expectedFailures: [/./],
  },
  "serialization/rsa-oaep.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {hash: SHA-1, modulusLength: 2048, name: RSA-OAEP, publicExponent: {0: 1, 1: 0, 2: 1}}",
      "serialization test {hash: SHA-256, modulusLength: 2048, name: RSA-OAEP, publicExponent: {0: 1, 1: 0, 2: 1}}",
    ],
  },
  "serialization/rsa-pss.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {hash: SHA-1, modulusLength: 2048, name: RSA-PSS, publicExponent: {0: 1, 1: 0, 2: 1}}",
      "serialization test {hash: SHA-256, modulusLength: 2048, name: RSA-PSS, publicExponent: {0: 1, 1: 0, 2: 1}}",
    ],
  },
  "serialization/rsassa-pkcs1-v1_5.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "serialization test {hash: SHA-1, modulusLength: 2048, name: RSASSA-PKCS1-v1_5, publicExponent: {0: 1, 1: 0, 2: 1}}",
      "serialization test {hash: SHA-256, modulusLength: 2048, name: RSASSA-PKCS1-v1_5, publicExponent: {0: 1, 1: 0, 2: 1}}",
    ],
  },
  "serialization/x25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: ["serialization test X25519", "serialization test {name: X25519}"],
  },
  "sharedarraybuffer.https.any.js": {
    comment:
      "engine: QuickJS in componentize-qjs has no WebAssembly, which the test uses to create a SharedArrayBuffer (here while the file loads, so no subtest runs)",
    expectedFailures: ["[harness status]"],
  },
  "sign_verify/ecdsa.https.any.js": {
    comment:
      "engine: componentize-qjs has no structuredClone, which the test calls directly while the file loads (getInvalidTestVectors), so no subtest runs; its keys are also spki and pkcs8, which are not implemented. unit/subtle-crypto.ts has the same invalid signatures",
    expectedFailures: ["[harness status]"],
  },
  "sign_verify/eddsa_curve25519.https.any.js": {
    comment: "spki/pkcs8 formats are not implemented",
    expectedFailures: [/^EdDSA Ed25519 (?!.*wrong algorithm)/],
  },
  "sign_verify/eddsa_small_order_points.https.any.js": {},
  "sign_verify/hmac.https.any.js": {},
  "sign_verify/rsa_pkcs.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "sign_verify/rsa_pss.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/./],
  },
  "wrapKey_unwrapKey/aes_kw_unwrapKey_failures.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [
      "AES-KW unwrapKey with a valid wrapped key",
      "AES-KW unwrapKey with a tampered wrapped key",
      "AES-KW unwrapKey with a wrapped key shorter than 24 bytes",
    ],
  },
  "wrapKey_unwrapKey/wrapKey_unwrapKey.https.any.js": {
    comment: "algorithm not implemented (RSA, ECDH, AES-CBC/CTR/KW, P-521, Ed448/X448)",
    expectedFailures: [/RSA-OAEP$/],
  },
} satisfies AreaExpectations;
