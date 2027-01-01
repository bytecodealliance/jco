/**
 * `jco:wintertc/crypto@0.1.0` for a Node.js host, on `node:crypto`.
 *
 * A component that uses jco-std's `crypto.subtle` imports this interface, and `jco transpile` and
 * `jco run` map it here by default. Every cryptographic operation runs in Node (OpenSSL), outside
 * the component, and key material stays here: the component holds `Key` resources, which are
 * handles in its own resource table, so it can neither read a key's material nor name a key it
 * wasn't given.
 *
 * The functions follow the interface's documentation (`wit/wintertc-0.1.0/crypto.wit`). A failure
 * is thrown as a `CryptoError`, whose `payload` is the interface's `error` record.
 *
 * This file imports nothing but `node:crypto`, so that Node can load it as it is.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  ECDH,
  generateKeyPairSync,
  pbkdf2Sync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import type { JsonWebKey, KeyObject } from "node:crypto";

/** The interface's `error` record. */
export interface ErrorRecord {
  /** The `DOMException` name the component throws. */
  name: string;
  message: string;
}

/** The interface's `jwk-material` record; absent members are empty strings. */
export interface JwkMaterial {
  k: string;
  x: string;
  y: string;
  d: string;
}

/** A failed operation. jco's bindings return `payload` to the component as the `error`. */
export class CryptoError extends Error {
  readonly payload: ErrorRecord;

  /**
   * @param name - The `DOMException` name.
   * @param message - The message.
   */
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.payload = { name, message };
  }
}

type Curve = "P-256" | "P-384" | "Ed25519" | "X25519";

/** What a key holds. */
type Material =
  | { readonly type: "secret"; readonly bytes: Buffer; readonly bits: number }
  | { readonly type: "private" | "public"; readonly curve: Curve; readonly object: KeyObject };

interface Entry {
  readonly material: Material;
  readonly extractable: boolean;
}

/** The material of the live keys. Only this module can read it. */
const entries = new WeakMap<Key, Entry>();

/**
 * The interface's `key` resource: a key held by the host.
 *
 * It has no members to read the material with; the functions below find it in `entries`.
 */
export class Key {
  /** Discard the material. jco's bindings call this when the component drops the key. */
  [Symbol.dispose](): void {
    const entry = entries.get(this);
    if (entry?.material.type === "secret") {
      entry.material.bytes.fill(0);
    }
    entries.delete(this);
  }
}

/**
 * Hold `material` as a new key.
 *
 * @param material - The material.
 * @param extractable - Whether the export functions may return it. Public keys always are.
 * @returns The key.
 */
function hold(material: Material, extractable: boolean): Key {
  const key = new Key();
  entries.set(key, { material, extractable: extractable || material.type === "public" });
  return key;
}

/**
 * The entry of a key.
 *
 * @param key - The key.
 * @returns Its material and whether it is extractable.
 * @throws `InvalidAccessError` if the key was disposed of.
 */
function entryOf(key: Key): Entry {
  const entry = entries.get(key);
  if (entry === undefined) {
    throw new CryptoError("InvalidAccessError", "unknown key");
  }
  return entry;
}

/** The error for a key used with an algorithm it isn't for. */
function wrongKey(): CryptoError {
  return new CryptoError("InvalidAccessError", "key does not support this operation");
}

/**
 * The bytes of a secret key.
 *
 * @param key - The key.
 * @returns The bytes.
 * @throws `InvalidAccessError` if it isn't a secret key.
 */
function secretBytes(key: Key): Buffer {
  const { material } = entryOf(key);
  if (material.type !== "secret") {
    throw wrongKey();
  }
  return material.bytes;
}

/**
 * The key object of an asymmetric key.
 *
 * @param key - The key.
 * @param type - The key type needed.
 * @param curves - The curves allowed.
 * @returns The key object and its curve.
 * @throws `InvalidAccessError` for any other key.
 */
function asymmetric(
  key: Key,
  type: "private" | "public",
  curves: readonly Curve[],
): { object: KeyObject; curve: Curve } {
  const { material } = entryOf(key);
  if (material.type !== type || !curves.includes(material.curve)) {
    throw wrongKey();
  }
  return material;
}

/**
 * Node's name for a hash.
 *
 * @param hash - The Web Crypto name.
 * @returns The name `node:crypto` takes.
 * @throws `NotSupportedError` for other names.
 */
function nodeHash(hash: string): string {
  switch (hash) {
    case "SHA-1":
      return "sha1";
    case "SHA-256":
      return "sha256";
    case "SHA-384":
      return "sha384";
    case "SHA-512":
      return "sha512";
    default:
      throw new CryptoError("NotSupportedError", `unsupported hash "${hash}"`);
  }
}

/**
 * Check a curve name.
 *
 * @param curve - The name.
 * @returns The curve.
 * @throws `NotSupportedError` for other names.
 */
function parseCurve(curve: string): Curve {
  if (curve === "P-256" || curve === "P-384" || curve === "Ed25519" || curve === "X25519") {
    return curve;
  }
  throw new CryptoError("NotSupportedError", `unsupported curve "${curve}"`);
}

/** Node's names for the NIST curves, and the size of their coordinates in bytes. */
const NIST = {
  "P-256": { name: "prime256v1", size: 32 },
  "P-384": { name: "secp384r1", size: 48 },
} as const;

/**
 * Whether a curve is a NIST curve.
 *
 * @param curve - The curve.
 * @returns `true` for P-256 and P-384.
 */
function isNist(curve: Curve): curve is "P-256" | "P-384" {
  return curve === "P-256" || curve === "P-384";
}

/**
 * Encode bytes as a JWK member.
 *
 * @param bytes - The bytes.
 * @returns Unpadded base64url.
 */
function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/**
 * Decode a JWK member strictly: Node's decoder skips characters it doesn't know.
 *
 * @param text - The member.
 * @param name - The member's name, for the error message.
 * @param length - The number of bytes it must decode to, if that is fixed.
 * @returns The bytes.
 * @throws `DataError` if the member is absent, not canonical base64url, or of another length.
 */
function decode(text: string, name: string, length?: number): Buffer {
  if (text === "") {
    throw new CryptoError("DataError", `JWK member "${name}" is missing`);
  }
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) {
    throw new CryptoError("DataError", `JWK member "${name}" is not valid base64url`);
  }
  if (length !== undefined && bytes.length !== length) {
    throw new CryptoError("DataError", `JWK member "${name}" must be ${String(length)} bytes`);
  }
  return bytes;
}

/**
 * Zero the bits of `bytes` after the first `bits`, which end in its last byte.
 *
 * @param bytes - The bytes.
 * @param bits - The length in bits.
 */
function clearUnusedBits(bytes: Buffer, bits: number): void {
  const unused = (8 - (bits % 8)) % 8;
  if (bytes.length > 0) {
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) & (0xff << unused);
  }
}

/**
 * A secret key holding the first `lengthBits` bits of `bytes`.
 *
 * @param bytes - The bytes, which the key takes over.
 * @param lengthBits - The length in bits, or 0 for all of them.
 * @param extractable - Whether the key is extractable.
 * @returns The key.
 * @throws `DataError` unless the length ends in the last byte.
 */
function secret(bytes: Buffer, lengthBits: number, extractable: boolean): Key {
  const bits = lengthBits === 0 ? bytes.length * 8 : lengthBits;
  if (Math.ceil(bits / 8) !== bytes.length) {
    throw new CryptoError("DataError", "length does not match the key data");
  }
  clearUnusedBits(bytes, bits);
  return hold({ type: "secret", bytes, bits }, extractable);
}

/**
 * Run a `node:crypto` call, reporting what it throws as `name`.
 *
 * @param name - The `DOMException` name for a failure.
 * @param message - The message for a failure.
 * @param operation - The call.
 * @returns What the call returns.
 */
function attempt<Value>(name: string, message: string, operation: () => Value): Value {
  try {
    return operation();
  } catch (error) {
    if (error instanceof CryptoError) {
      throw error;
    }
    throw new CryptoError(name, message);
  }
}

/**
 * A key object from JWK members.
 *
 * @param type - Whether the members are of a private or a public key.
 * @param jwk - The members. Node checks that the point is on the curve and that it is the private
 *   key's.
 * @returns The key object.
 * @throws `DataError` if Node refuses the key.
 */
function fromJwk(type: "private" | "public", jwk: JsonWebKey): KeyObject {
  return attempt("DataError", `invalid ${type} key`, () =>
    type === "private"
      ? createPrivateKey({ key: jwk, format: "jwk" })
      : createPublicKey({ key: jwk, format: "jwk" }),
  );
}

/**
 * The JWK members of a key object.
 *
 * @param object - The key object.
 * @returns `x`, `y` and `d`, as far as the key has them.
 */
function toJwk(object: KeyObject): JwkMaterial {
  const jwk = object.export({ format: "jwk" });
  return { k: "", x: jwk.x ?? "", y: jwk.y ?? "", d: jwk.d ?? "" };
}

/** The digest of `data` with `hash`. */
export function digest(hash: string, data: Uint8Array): Uint8Array {
  return createHash(nodeHash(hash)).update(data).digest();
}

/** A secret key from bytes. */
export function importSecret(material: Uint8Array, lengthBits: number, extractable: boolean): Key {
  return secret(Buffer.from(material), lengthBits, extractable);
}

/** A random secret key. */
export function generateSecret(lengthBits: number, extractable: boolean): Key {
  if (lengthBits === 0) {
    throw new CryptoError("OperationError", "key length must not be zero");
  }
  return secret(randomBytes(Math.ceil(lengthBits / 8)), lengthBits, extractable);
}

/** A random private key on `curve`. */
export function generatePrivate(curve: string, extractable: boolean): Key {
  const parsed = parseCurve(curve);
  const { privateKey } = attempt("OperationError", "key generation failed", () => {
    switch (parsed) {
      case "Ed25519":
        return generateKeyPairSync("ed25519");
      case "X25519":
        return generateKeyPairSync("x25519");
      default:
        return generateKeyPairSync("ec", { namedCurve: NIST[parsed].name });
    }
  });
  return hold({ type: "private", curve: parsed, object: privateKey }, extractable);
}

/** A public key from its raw form. */
export function importPublicRaw(curve: string, material: Uint8Array): Key {
  const parsed = parseCurve(curve);
  let jwk: JsonWebKey;
  if (isNist(parsed)) {
    const { name, size } = NIST[parsed];
    // An uncompressed point, or a compressed one; not the point at infinity or the hybrid form.
    const compressed = material.length === 1 + size && (material[0] === 2 || material[0] === 3);
    if (!compressed && !(material.length === 1 + 2 * size && material[0] === 4)) {
      throw new CryptoError("DataError", "invalid EC public key");
    }
    const point = attempt("DataError", "invalid EC public key", () =>
      Buffer.from(ECDH.convertKey(material, name, undefined, undefined, "uncompressed")),
    );
    jwk = {
      kty: "EC",
      crv: parsed,
      x: encode(point.subarray(1, 1 + size)),
      y: encode(point.subarray(1 + size)),
    };
  } else {
    if (material.length !== 32) {
      throw new CryptoError("DataError", "public key must be 32 bytes");
    }
    jwk = { kty: "OKP", crv: parsed, x: encode(material) };
  }
  return hold({ type: "public", curve: parsed, object: fromJwk("public", jwk) }, true);
}

/** A key from JWK members. */
export function importJwk(
  curve: string,
  material: JwkMaterial,
  isPrivate: boolean,
  lengthBits: number,
  extractable: boolean,
): Key {
  if (curve === "") {
    return secret(decode(material.k, "k"), lengthBits, extractable);
  }
  const parsed = parseCurve(curve);
  const type = isPrivate ? "private" : "public";
  let jwk: JsonWebKey;
  if (isNist(parsed)) {
    const { size } = NIST[parsed];
    decode(material.x, "x", size);
    decode(material.y, "y", size);
    jwk = { kty: "EC", crv: parsed, x: material.x, y: material.y };
    if (isPrivate) {
      decode(material.d, "d", size);
      jwk.d = material.d;
    }
  } else {
    decode(material.x, "x", 32);
    jwk = { kty: "OKP", crv: parsed, x: material.x };
    if (isPrivate) {
      decode(material.d, "d", 32);
      jwk.d = material.d;
    }
  }
  // Node refuses a private key whose public members aren't its own; make sure of it.
  const object = fromJwk(type, jwk);
  if (isPrivate) {
    const derived = toJwk(createPublicKey(object));
    if (derived.x !== material.x || derived.y !== (jwk.y ?? "")) {
      throw new CryptoError("DataError", 'JWK public members do not match "d"');
    }
  }
  return hold({ type, curve: parsed, object }, extractable);
}

/** The public key of a private key. */
export function publicKey(key: Key): Key {
  const { material } = entryOf(key);
  if (material.type !== "private") {
    throw new CryptoError("InvalidAccessError", "key is not a private key");
  }
  return hold(
    { type: "public", curve: material.curve, object: createPublicKey(material.object) },
    true,
  );
}

/** The length of a secret key in bits; 0 for an asymmetric key. */
export function secretLength(key: Key): number {
  const { material } = entryOf(key);
  return material.type === "secret" ? material.bits : 0;
}

/** Discard a key's material. */
export function disposeKey(key: Key): void {
  key[Symbol.dispose]();
}

/**
 * The material of a key that may leave the host.
 *
 * @param key - The key.
 * @returns The material.
 * @throws `InvalidAccessError` if the key isn't extractable.
 */
function exportable(key: Key): Material {
  const entry = entryOf(key);
  if (!entry.extractable) {
    throw new CryptoError("InvalidAccessError", "key is not extractable");
  }
  return entry.material;
}

/** The raw export of a secret or public key. */
export function exportRaw(key: Key): Uint8Array {
  const material = exportable(key);
  if (material.type === "secret") {
    return Buffer.from(material.bytes);
  }
  if (material.type === "private") {
    throw new CryptoError("InvalidAccessError", "key cannot be exported as raw");
  }
  const jwk = toJwk(material.object);
  const x = Buffer.from(jwk.x, "base64url");
  return isNist(material.curve)
    ? Buffer.concat([Buffer.from([4]), x, Buffer.from(jwk.y, "base64url")])
    : x;
}

/** The key-material members of the JWK export. */
export function exportJwk(key: Key): JwkMaterial {
  const material = exportable(key);
  return material.type === "secret"
    ? { k: encode(material.bytes), x: "", y: "", d: "" }
    : toJwk(material.object);
}

/** HMAC of `data` with a secret key. */
export function hmacSign(key: Key, hash: string, data: Uint8Array): Uint8Array {
  return createHmac(nodeHash(hash), secretBytes(key)).update(data).digest();
}

/** Whether `signature` is the HMAC of `data`, compared in constant time. */
export function hmacVerify(
  key: Key,
  hash: string,
  data: Uint8Array,
  signature: Uint8Array,
): boolean {
  const expected = hmacSign(key, hash, data);
  return expected.length === signature.length && timingSafeEqual(expected, signature);
}

/**
 * Check a derivation length in bits.
 *
 * @param lengthBits - The length.
 * @returns The length in bytes.
 * @throws `OperationError` unless it is a multiple of 8.
 */
function deriveLength(lengthBits: number): number {
  if (lengthBits % 8 !== 0) {
    throw new CryptoError("OperationError", "length must be a multiple of 8");
  }
  return lengthBits / 8;
}

/** HKDF (RFC 5869) output from a secret key. */
export function hkdfDerive(
  key: Key,
  hash: string,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBits: number,
): Uint8Array {
  const algorithm = nodeHash(hash);
  const inputKey = secretBytes(key);
  const length = deriveLength(lengthBits);
  // Extract and expand on Node's HMAC: `hkdfSync` limits `info` to 1024 bytes, which the Web
  // Cryptography API doesn't.
  const pseudorandomKey = createHmac(algorithm, salt).update(inputKey).digest();
  const blocks = Math.ceil(length / pseudorandomKey.length);
  if (blocks > 255) {
    throw new CryptoError("OperationError", "HKDF output is too long");
  }
  const output = Buffer.alloc(blocks * pseudorandomKey.length);
  let previous: Buffer = Buffer.alloc(0);
  for (let block = 1; block <= blocks; block++) {
    previous = createHmac(algorithm, pseudorandomKey)
      .update(previous)
      .update(info)
      .update(Buffer.from([block]))
      .digest();
    previous.copy(output, (block - 1) * pseudorandomKey.length);
  }
  pseudorandomKey.fill(0);
  return output.subarray(0, length);
}

/** PBKDF2 (RFC 8018) output from a secret key. */
export function pbkdf2Derive(
  key: Key,
  hash: string,
  salt: Uint8Array,
  iterations: number,
  lengthBits: number,
): Uint8Array {
  const algorithm = nodeHash(hash);
  const password = secretBytes(key);
  if (iterations === 0) {
    throw new CryptoError("OperationError", "iterations must not be zero");
  }
  const length = deriveLength(lengthBits);
  if (length === 0) {
    return new Uint8Array(0);
  }
  return attempt("OperationError", "PBKDF2 derivation failed", () =>
    pbkdf2Sync(password, salt, iterations, length, algorithm),
  );
}

/** The X25519 shared secret of a private and a public key. */
export function x25519Derive(
  privateKey: Key,
  publicKey: Key,
  truncate: boolean,
  lengthBits: number,
): Uint8Array {
  const own = asymmetric(privateKey, "private", ["X25519"]);
  const theirs = asymmetric(publicKey, "public", ["X25519"]);
  // OpenSSL refuses a public key of small order, whose shared secret is all zeros.
  const zeros = "X25519 shared secret is all zeros";
  const shared = attempt("OperationError", zeros, () =>
    diffieHellman({ privateKey: own.object, publicKey: theirs.object }),
  );
  if (shared.every((byte) => byte === 0)) {
    throw new CryptoError("OperationError", zeros);
  }
  if (!truncate) {
    return shared;
  }
  if (lengthBits > shared.length * 8) {
    throw new CryptoError("OperationError", "length is longer than the shared secret");
  }
  const output = Buffer.from(shared.subarray(0, Math.ceil(lengthBits / 8)));
  clearUnusedBits(output, lengthBits);
  return output;
}

/** As `hkdfDerive`, but the output becomes a secret key. */
export function hkdfDeriveKey(
  key: Key,
  hash: string,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBits: number,
  extractable: boolean,
): Key {
  return secret(Buffer.from(hkdfDerive(key, hash, salt, info, lengthBits)), 0, extractable);
}

/** As `pbkdf2Derive`, but the output becomes a secret key. */
export function pbkdf2DeriveKey(
  key: Key,
  hash: string,
  salt: Uint8Array,
  iterations: number,
  lengthBits: number,
  extractable: boolean,
): Key {
  const output = pbkdf2Derive(key, hash, salt, iterations, lengthBits);
  return secret(Buffer.from(output), 0, extractable);
}

/** As `x25519Derive`, but the output becomes a secret key. */
export function x25519DeriveKey(
  privateKey: Key,
  publicKey: Key,
  truncate: boolean,
  lengthBits: number,
  extractable: boolean,
): Key {
  const output = x25519Derive(privateKey, publicKey, truncate, lengthBits);
  // A truncated secret keeps its length in bits; a key of no bits has no bytes either.
  return secret(Buffer.from(output), truncate ? lengthBits : 0, extractable);
}

/**
 * The AES-GCM cipher name for a key, and the tag length in bytes.
 *
 * @param key - The key.
 * @param iv - The initialization vector.
 * @param tagLengthBits - The tag length in bits.
 * @returns The key's bytes, Node's cipher name and the tag length in bytes.
 * @throws `OperationError` for a key, IV or tag length AES-GCM doesn't take.
 */
function gcmParameters(
  key: Key,
  iv: Uint8Array,
  tagLengthBits: number,
): { bytes: Buffer; cipher: "aes-128-gcm" | "aes-192-gcm" | "aes-256-gcm"; tagLength: number } {
  const bytes = secretBytes(key);
  if (bytes.length !== 16 && bytes.length !== 24 && bytes.length !== 32) {
    throw new CryptoError("OperationError", "AES key must be 128, 192 or 256 bits");
  }
  if (![32, 64, 96, 104, 112, 120, 128].includes(tagLengthBits)) {
    throw new CryptoError("OperationError", "invalid AES-GCM tag length");
  }
  if (iv.length === 0) {
    throw new CryptoError("OperationError", "AES-GCM iv must not be empty");
  }
  return {
    bytes,
    cipher: `aes-${bytes.length === 16 ? "128" : bytes.length === 24 ? "192" : "256"}-gcm`,
    tagLength: tagLengthBits / 8,
  };
}

/** AES-GCM encryption: the ciphertext followed by the tag. */
export function aesGcmEncrypt(
  key: Key,
  iv: Uint8Array,
  additionalData: Uint8Array,
  tagLengthBits: number,
  plaintext: Uint8Array,
): Uint8Array {
  const { bytes, cipher, tagLength } = gcmParameters(key, iv, tagLengthBits);
  return attempt("OperationError", "AES-GCM encryption failed", () => {
    const encryption = createCipheriv(cipher, bytes, iv, { authTagLength: tagLength });
    encryption.setAAD(additionalData);
    return Buffer.concat([
      encryption.update(plaintext),
      encryption.final(),
      encryption.getAuthTag(),
    ]);
  });
}

/** AES-GCM decryption of a ciphertext followed by its tag. */
export function aesGcmDecrypt(
  key: Key,
  iv: Uint8Array,
  additionalData: Uint8Array,
  tagLengthBits: number,
  ciphertext: Uint8Array,
): Uint8Array {
  const { bytes, cipher, tagLength } = gcmParameters(key, iv, tagLengthBits);
  const failed = "AES-GCM decryption failed";
  if (ciphertext.length < tagLength) {
    throw new CryptoError("OperationError", failed);
  }
  return attempt("OperationError", failed, () => {
    const decryption = createDecipheriv(cipher, bytes, iv, { authTagLength: tagLength });
    decryption.setAuthTag(ciphertext.subarray(ciphertext.length - tagLength));
    decryption.setAAD(additionalData);
    return Buffer.concat([
      decryption.update(ciphertext.subarray(0, ciphertext.length - tagLength)),
      decryption.final(),
    ]);
  });
}

/** An ECDSA signature, `r` then `s`. */
export function ecdsaSign(key: Key, hash: string, data: Uint8Array): Uint8Array {
  const algorithm = nodeHash(hash);
  const { object } = asymmetric(key, "private", ["P-256", "P-384"]);
  return attempt("OperationError", "ECDSA signing failed", () =>
    sign(algorithm, data, { key: object, dsaEncoding: "ieee-p1363" }),
  );
}

/** Whether `signature` is a valid ECDSA signature of `data`. */
export function ecdsaVerify(
  key: Key,
  hash: string,
  data: Uint8Array,
  signature: Uint8Array,
): boolean {
  const algorithm = nodeHash(hash);
  const { object, curve } = asymmetric(key, "public", ["P-256", "P-384"]);
  // A malformed signature is simply invalid.
  if (!isNist(curve) || signature.length !== 2 * NIST[curve].size) {
    return false;
  }
  try {
    return verify(algorithm, data, { key: object, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}

/** An Ed25519 signature of `data`. */
export function ed25519Sign(key: Key, data: Uint8Array): Uint8Array {
  const { object } = asymmetric(key, "private", ["Ed25519"]);
  return attempt("OperationError", "Ed25519 signing failed", () => sign(null, data, object));
}

/**
 * The encodings of the Ed25519 points of small order, without the sign bit: the y coordinates 0,
 * 1, the two of the points of order 8, and p - 1, and the non-canonical p and p + 1.
 */
const SMALL_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

/**
 * Whether 32 bytes encode an Ed25519 point of small order.
 *
 * @param point - The encoded point.
 * @returns `true` for the points whose order divides 8.
 */
function hasSmallOrder(point: Uint8Array): boolean {
  const unsigned = Buffer.from(point);
  unsigned[31] = (unsigned[31] ?? 0) & 0x7f;
  return SMALL_ORDER.includes(unsigned.toString("hex"));
}

/**
 * Whether `signature` is a valid Ed25519 signature of `data`.
 *
 * As the Web Cryptography API requires, a public key or an `R` of small order is refused, which
 * OpenSSL alone would accept.
 */
export function ed25519Verify(key: Key, data: Uint8Array, signature: Uint8Array): boolean {
  const { object } = asymmetric(key, "public", ["Ed25519"]);
  if (signature.length !== 64 || hasSmallOrder(signature.subarray(0, 32))) {
    return false;
  }
  if (hasSmallOrder(Buffer.from(toJwk(object).x, "base64url"))) {
    return false;
  }
  try {
    return verify(null, data, object, signature);
  } catch {
    return false;
  }
}
