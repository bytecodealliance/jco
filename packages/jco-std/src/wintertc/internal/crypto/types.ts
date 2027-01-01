/**
 * The dictionaries, enums and identifiers of the Web Cryptography API.
 */
import type { CryptoKey } from "./key.js";

/** The kind of a key. */
export type KeyType = "public" | "private" | "secret";

/** What a key may be used for. */
export type KeyUsage =
  | "encrypt"
  | "decrypt"
  | "sign"
  | "verify"
  | "deriveKey"
  | "deriveBits"
  | "wrapKey"
  | "unwrapKey";

/** A key import or export format. */
export type KeyFormat = "raw" | "spki" | "pkcs8" | "jwk";

/** Bytes passed in: an `ArrayBuffer` or a view of one. */
export type BufferSource = ArrayBufferView | ArrayBuffer;

/** The `Algorithm` dictionary. */
export interface Algorithm {
  name: string;
}

/** An algorithm name, or a dictionary with its parameters. */
export type AlgorithmIdentifier = Algorithm | string;

/** An algorithm identifier for a hash function, such as `"SHA-256"`. */
export type HashAlgorithmIdentifier = AlgorithmIdentifier;

/** The `KeyAlgorithm` dictionary. */
export interface KeyAlgorithm {
  name: string;
}

/** The `HmacImportParams` dictionary. */
export interface HmacImportParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
  length?: number;
}

/** The `HmacKeyGenParams` dictionary. */
export interface HmacKeyGenParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
  length?: number;
}

/** The `HmacKeyAlgorithm` dictionary. */
export interface HmacKeyAlgorithm extends KeyAlgorithm {
  hash: KeyAlgorithm;
  length: number;
}

/** The `AesKeyGenParams` dictionary. */
export interface AesKeyGenParams extends Algorithm {
  length: number;
}

/** The `AesDerivedKeyParams` dictionary. */
export interface AesDerivedKeyParams extends Algorithm {
  length: number;
}

/** The `AesKeyAlgorithm` dictionary. */
export interface AesKeyAlgorithm extends KeyAlgorithm {
  length: number;
}

/** The `AesGcmParams` dictionary. */
export interface AesGcmParams extends Algorithm {
  iv: BufferSource;
  additionalData?: BufferSource;
  tagLength?: number;
}

/** The `HkdfParams` dictionary. */
export interface HkdfParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
  salt: BufferSource;
  info: BufferSource;
}

/** The `Pbkdf2Params` dictionary. */
export interface Pbkdf2Params extends Algorithm {
  salt: BufferSource;
  iterations: number;
  hash: HashAlgorithmIdentifier;
}

/** The `EcKeyGenParams` dictionary. */
export interface EcKeyGenParams extends Algorithm {
  namedCurve: string;
}

/** The `EcKeyImportParams` dictionary. */
export interface EcKeyImportParams extends Algorithm {
  namedCurve: string;
}

/** The `EcKeyAlgorithm` dictionary. */
export interface EcKeyAlgorithm extends KeyAlgorithm {
  namedCurve: string;
}

/** The `EcdsaParams` dictionary. */
export interface EcdsaParams extends Algorithm {
  hash: HashAlgorithmIdentifier;
}

/** The `EcdhKeyDeriveParams` dictionary, also used by X25519. */
export interface EcdhKeyDeriveParams extends Algorithm {
  public: CryptoKey;
}

/** The `CryptoKeyPair` dictionary. */
export interface CryptoKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** The `RsaOtherPrimesInfo` dictionary. */
export interface RsaOtherPrimesInfo {
  r?: string;
  d?: string;
  t?: string;
}

/** The `JsonWebKey` dictionary. */
export interface JsonWebKey {
  kty?: string;
  use?: string;
  key_ops?: string[];
  alg?: string;
  ext?: boolean;
  crv?: string;
  x?: string;
  y?: string;
  d?: string;
  n?: string;
  e?: string;
  p?: string;
  q?: string;
  dp?: string;
  dq?: string;
  qi?: string;
  oth?: RsaOtherPrimesInfo[];
  k?: string;
}
