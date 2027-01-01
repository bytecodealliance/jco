/**
 * Tests for `SubtleCrypto` and `CryptoKey` over `jco:wintertc/crypto`, as a host provides it: known-answer
 * vectors from the NIST and RFC test suites, and fixed keys, signatures and outputs made with
 * Node's own `crypto.subtle`, so that keys and results are checked to match another implementation.
 */
import { describe, expect, test } from "vitest";

import { btoa } from "../../../src/wintertc/base64.js";
import { Crypto, crypto } from "../../../src/wintertc/crypto.js";
import { DOMException } from "../../../src/wintertc/dom-exception.js";
import { TextDecoder, TextEncoder } from "../../../src/wintertc/encoding.js";
import { CryptoKey, SubtleCrypto, disposeCryptoKey } from "../../../src/wintertc/subtle-crypto.js";
import type {
  CryptoKeyPair,
  HmacKeyAlgorithm,
  JsonWebKey,
  KeyUsage,
} from "../../../src/wintertc/subtle-crypto.js";

/** Our implementation. */
const subtle = crypto.subtle;

/**
 * Decode a hexadecimal string.
 *
 * @param text - Hex digits.
 * @returns The bytes.
 */
function hex(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Encode bytes as hexadecimal.
 *
 * @param bytes - The bytes.
 * @returns Hex digits.
 */
function toHex(bytes: ArrayBuffer | Uint8Array): string {
  let text = "";
  for (const byte of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) {
    text += byte.toString(16).padStart(2, "0");
  }
  return text;
}

/**
 * Encode bytes as base64url without padding.
 *
 * @param bytes - The bytes.
 * @returns The base64url text.
 */
function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * UTF-8 bytes of a string.
 *
 * @param text - The text.
 * @returns The bytes.
 */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Await a rejection and check it is a `DOMException` (or `TypeError`) named `name`.
 *
 * @param promise - The promise expected to reject.
 * @param name - The expected error name.
 * @returns A promise that settles when checked.
 */
async function rejectsWith(promise: Promise<unknown>, name: string): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  expect(caught).not.toBeNull();
  expect((caught as Error).name).toBe(name);
  if (name !== "TypeError") {
    expect(caught).toBeInstanceOf(DOMException);
  }
}

/**
 * Sort `key_ops`, whose order may differ between implementations, for comparing JWKs.
 *
 * @param jwk - A JWK.
 * @returns The JWK with sorted `key_ops`.
 */
function normalJwk(jwk: JsonWebKey): JsonWebKey {
  const copy = { ...jwk };
  if (copy.key_ops) {
    copy.key_ops = [...copy.key_ops].sort();
  }
  return copy;
}

describe("crypto.subtle", () => {
  test("is a SubtleCrypto, the same object on every read", () => {
    expect(crypto.subtle).toBeInstanceOf(SubtleCrypto);
    expect(crypto.subtle).toBe(crypto.subtle);
  });

  test("Crypto, SubtleCrypto and CryptoKey have illegal constructors and string tags", async () => {
    expect(() => new Crypto()).toThrow(TypeError);
    expect(() => new SubtleCrypto()).toThrow(TypeError);
    expect(() => new CryptoKey()).toThrow(TypeError);
    expect(crypto).toBeInstanceOf(Crypto);
    expect(Object.prototype.toString.call(crypto)).toBe("[object Crypto]");
    expect(Object.prototype.toString.call(crypto.subtle)).toBe("[object SubtleCrypto]");
    const key = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    expect(Object.prototype.toString.call(key)).toBe("[object CryptoKey]");
    const descriptor = Object.getOwnPropertyDescriptor(CryptoKey.prototype, Symbol.toStringTag);
    expect(typeof descriptor?.get).toBe("function");
    expect(descriptor?.enumerable).toBe(false);
    expect(Object.keys(key)).toEqual([]);
  });
});

describe("digest", () => {
  // FIPS 180 examples for "abc".
  const vectors: Array<[string, string]> = [
    ["SHA-1", "a9993e364706816aba3e25717850c26c9cd0d89d"],
    ["SHA-256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "SHA-384",
      "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
    ],
    [
      "SHA-512",
      "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
    ],
  ];
  for (const [name, expected] of vectors) {
    test(`${name} of "abc"`, async () => {
      expect(toHex(await subtle.digest(name, utf8("abc")))).toBe(expected);
      expect(toHex(await subtle.digest({ name: name.toLowerCase() }, utf8("abc")))).toBe(expected);
    });
  }

  test("matches Node for a large input and accepts an ArrayBuffer", async () => {
    const data = new Uint8Array(100_000).map((_, i) => i * 7);
    // Node's digests of `data`.
    const expected: Record<string, string> = {
      "SHA-1": "db6498cdec44effeaa7284401972c6af8645d842",
      "SHA-256": "931030b89f42c06dcdda12a43dfcd601d745d11bbb5fcd1a00fea442e8405157",
      "SHA-384":
        "25bec0a179599c2fa22cdb24b3a585fda3db4d04edf45a9d23065252de43bed252cba70705524ba5def9bb0a0798bc2c",
      "SHA-512":
        "7d50c71109cca3d623c5fc4d3730f54c72e1bba09015e00ceeb0af9d361b04c2eb67eea8fd2b0105295bca3ff9d038f2ed4fc64991b9aaea70225b166a7ead15",
    };
    for (const [name, digest] of Object.entries(expected)) {
      expect(toHex(await subtle.digest(name, data.buffer))).toBe(digest);
      expect(toHex(await subtle.digest(name, data))).toBe(digest);
    }
  });

  test("unknown algorithms reject with NotSupportedError", async () => {
    await rejectsWith(subtle.digest("MD5", utf8("abc")), "NotSupportedError");
    await rejectsWith(subtle.digest("SHA-224", utf8("abc")), "NotSupportedError");
  });
});

describe("HMAC", () => {
  // RFC 4231 test case 2.
  const key = utf8("Jefe");
  const data = utf8("what do ya want for nothing?");
  const vectors: Array<[string, string]> = [
    ["SHA-256", "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"],
    [
      "SHA-384",
      "af45d2e376484031617f78d2b58a6b1b9c7ef464f5a01b47e42ec3736322445e8e2240ca5e69e2c78b3239ecfab21649",
    ],
    [
      "SHA-512",
      "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737",
    ],
  ];
  for (const [hash, expected] of vectors) {
    test(`RFC 4231 case 2 with ${hash}`, async () => {
      const k = await subtle.importKey("raw", key, { name: "HMAC", hash }, false, [
        "sign",
        "verify",
      ]);
      expect(k.type).toBe("secret");
      expect(k.extractable).toBe(false);
      expect(k.algorithm).toEqual({ name: "HMAC", hash: { name: hash }, length: 32 });
      expect(k.usages).toEqual(["sign", "verify"]);
      const signature = await subtle.sign("HMAC", k, data);
      expect(toHex(signature)).toBe(expected);
      expect(await subtle.verify("HMAC", k, new Uint8Array(signature), data)).toBe(true);
      expect(await subtle.verify("HMAC", k, new Uint8Array(signature), utf8("other"))).toBe(false);
      expect(await subtle.verify("HMAC", k, new Uint8Array(signature).slice(1), data)).toBe(false);
    });
  }

  test("generated keys have the hash block size and round-trip through jwk", async () => {
    const k = await subtle.generateKey({ name: "HMAC", hash: "SHA-384" }, true, ["sign", "verify"]);
    expect(k.algorithm).toEqual({ name: "HMAC", hash: { name: "SHA-384" }, length: 1024 });
    const jwk = await subtle.exportKey("jwk", k);
    expect(jwk.kty).toBe("oct");
    expect(jwk.alg).toBe("HS384");
    expect(jwk.ext).toBe(true);
    const raw = new Uint8Array(await subtle.exportKey("raw", k));
    expect(raw.length).toBe(128);
    expect(jwk.k).toBe(b64url(raw));

    const reimported = await subtle.importKey("jwk", jwk, { name: "HMAC", hash: "SHA-384" }, true, [
      "sign",
      "verify",
    ]);
    expect(normalJwk(await subtle.exportKey("jwk", reimported))).toEqual(normalJwk(jwk));
    const data = utf8("round trip");
    expect(toHex(await subtle.sign("HMAC", k, data))).toBe(
      toHex(await subtle.sign("HMAC", reimported, data)),
    );
  });

  test("imports a Node jwk and honours length", async () => {
    // A jwk Node exported for the key bytes 0 to 31, and Node's signature of "x" with it.
    const jwk: JsonWebKey = {
      key_ops: ["sign"],
      ext: true,
      alg: "HS256",
      kty: "oct",
      k: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
    };
    const ours = await subtle.importKey("jwk", jwk, { name: "HMAC", hash: "SHA-256" }, true, [
      "sign",
    ]);
    expect((ours.algorithm as HmacKeyAlgorithm).length).toBe(256);
    expect(toHex(await subtle.sign("HMAC", ours, utf8("x")))).toBe(
      "b3fb46c7f2e3cc97b59aa0d9eeb0fbc8185c9845b7a41de32ad6dc83fce56324",
    );
    expect(normalJwk(await subtle.exportKey("jwk", ours))).toEqual(normalJwk(jwk));

    const raw = new Uint8Array(32).map((_, i) => i);
    const short = await subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256", length: 250 },
      false,
      ["sign"],
    );
    expect((short.algorithm as HmacKeyAlgorithm).length).toBe(250);
    await rejectsWith(
      subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256", length: 0 }, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256", length: 248 }, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256", length: 264 }, false, ["sign"]),
      "DataError",
    );
  });

  test("a length inside the last byte drops the bits after it, as in Node", async () => {
    const raw = new Uint8Array(32).map((_, i) => 255 - i);
    // Node's last key byte and signature of "x", by length.
    const vectors: Array<[number, number, string]> = [
      [256, 0xe0, "6661bff54292d255bda6a8bcd25bbed68859ed62d92853db7f17f823f4f428a5"],
      [250, 0xc0, "1ea433e2184f376e345e3195854d2023b12a16f9260933992cbf4bb8cfeb4a6b"],
      [249, 0x80, "d5fd9acec301d0a04ad54b84554a4a9e4538265b608999acf3dc4850fd2492a7"],
    ];
    for (const [length, last, signature] of vectors) {
      const alg = { name: "HMAC", hash: "SHA-256", length };
      const fromRaw = await subtle.importKey("raw", raw, alg, true, ["sign"]);
      const jwk: JsonWebKey = { kty: "oct", k: b64url(raw) };
      const fromJwk = await subtle.importKey("jwk", jwk, alg, true, ["sign"]);
      for (const key of [fromRaw, fromJwk]) {
        expect(key.algorithm).toEqual({ name: "HMAC", hash: { name: "SHA-256" }, length });
        expect(new Uint8Array(await subtle.exportKey("raw", key))[31]).toBe(last);
        expect(toHex(await subtle.sign("HMAC", key, utf8("x")))).toBe(signature);
      }
    }

    const alg = { name: "HMAC", hash: "SHA-256", length: 9 };
    const generated = await subtle.generateKey(alg, true, ["sign"]);
    expect((generated.algorithm as HmacKeyAlgorithm).length).toBe(9);
    const bytes = new Uint8Array(await subtle.exportKey("raw", generated));
    expect(bytes.length).toBe(2);
    expect(bytes[1] & 0x7f).toBe(0);
  });

  test("jwk checks", async () => {
    const base: JsonWebKey = { kty: "oct", k: b64url(utf8("0123456789abcdef")) };
    const alg = { name: "HMAC", hash: "SHA-256" };
    await rejectsWith(
      subtle.importKey("jwk", { ...base, alg: "HS512" }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("jwk", { ...base, kty: "EC" }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("jwk", { ...base, use: "enc" }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("jwk", { ...base, key_ops: ["verify"] }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("jwk", { ...base, ext: false }, alg, true, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("jwk", { ...base, k: "not base64!" }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(subtle.importKey("jwk", { kty: "oct" }, alg, false, ["sign"]), "DataError");
    const ok = await subtle.importKey(
      "jwk",
      { ...base, alg: "HS256", key_ops: ["sign", "verify"] },
      alg,
      false,
      ["sign"],
    );
    expect(ok.usages).toEqual(["sign"]);
  });
});

describe("HKDF", () => {
  test("RFC 5869 test case 1", async () => {
    const ikm = hex("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
    const salt = hex("000102030405060708090a0b0c");
    const info = hex("f0f1f2f3f4f5f6f7f8f9");
    const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    expect(key.algorithm).toEqual({ name: "HKDF" });
    const bits = await subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      key,
      42 * 8,
    );
    expect(toHex(bits)).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
    expect(
      (await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, 0)).byteLength,
    ).toBe(0);
    await rejectsWith(
      subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, 12),
      "OperationError",
    );
    await rejectsWith(
      subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, null),
      "OperationError",
    );
    await rejectsWith(
      subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, 256 * 255 + 8),
      "OperationError",
    );
  });

  test("deriveKey to HMAC matches Node", async () => {
    const ikm = utf8("input keying material");
    const params = { name: "HKDF", hash: "SHA-512", salt: utf8("salt"), info: utf8("info") };
    const ours = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
    const derived = await subtle.deriveKey(params, ours, { name: "HMAC", hash: "SHA-256" }, true, [
      "sign",
    ]);
    expect(derived.algorithm).toEqual({ name: "HMAC", hash: { name: "SHA-256" }, length: 512 });
    // The key Node derives with the same parameters.
    expect(toHex(await subtle.exportKey("raw", derived))).toBe(
      "2224ea30c36c36b77b7d471b5303615099085277769fd98635b045a54072c0e1" +
        "39c7fdd4908b37b9fb962fc3160e7e7f77faca83c5774972a4f454e0b48ade68",
    );
  });

  test("keys are raw-only, never extractable, and cannot be exported", async () => {
    await rejectsWith(
      subtle.importKey("raw", utf8("k"), "HKDF", true, ["deriveBits"]),
      "SyntaxError",
    );
    await rejectsWith(subtle.importKey("raw", utf8("k"), "HKDF", false, ["sign"]), "SyntaxError");
    await rejectsWith(
      subtle.importKey("jwk", { kty: "oct", k: "AA" }, "HKDF", false, ["deriveBits"]),
      "NotSupportedError",
    );
    const key = await subtle.importKey("raw", utf8("k"), "HKDF", false, ["deriveBits"]);
    await rejectsWith(subtle.exportKey("raw", key), "NotSupportedError");
  });
});

describe("PBKDF2", () => {
  // RFC 6070.
  test("RFC 6070 vectors (SHA-1)", async () => {
    const key = await subtle.importKey("raw", utf8("password"), "PBKDF2", false, ["deriveBits"]);
    const one = await subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-1", salt: utf8("salt"), iterations: 1 },
      key,
      160,
    );
    expect(toHex(one)).toBe("0c60c80f961f0e71f3a9b524af6012062fe037a6");
    const many = await subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-1", salt: utf8("salt"), iterations: 4096 },
      key,
      160,
    );
    expect(toHex(many)).toBe("4b007901b765489abead49d926f721d065a429c1");
    await rejectsWith(
      subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-1", salt: utf8("salt"), iterations: 0 },
        key,
        160,
      ),
      "OperationError",
    );
  });

  test("missing members reject with TypeError", async () => {
    const key = await subtle.importKey("raw", utf8("password"), "PBKDF2", false, ["deriveBits"]);
    await rejectsWith(
      subtle.deriveBits({ name: "PBKDF2", hash: "SHA-1", iterations: 1 }, key, 160),
      "TypeError",
    );
    await rejectsWith(
      subtle.deriveBits({ name: "PBKDF2", salt: utf8("s"), iterations: 1 }, key, 160),
      "TypeError",
    );
  });

  test("deriveKey to AES-GCM matches Node", async () => {
    const params = { name: "PBKDF2", hash: "SHA-256", salt: utf8("NaCl"), iterations: 1000 };
    const ours = await subtle.importKey("raw", utf8("secret"), "PBKDF2", false, ["deriveKey"]);
    const derived = await subtle.deriveKey(params, ours, { name: "AES-GCM", length: 256 }, true, [
      "encrypt",
      "decrypt",
    ]);
    expect(derived.algorithm).toEqual({ name: "AES-GCM", length: 256 });
    // The key Node derives with the same parameters.
    expect(toHex(await subtle.exportKey("raw", derived))).toBe(
      "e786e0cbe6eee4cd03073a2c1075a80b84c518d071741deb63317dd51e826a11",
    );
    await rejectsWith(
      subtle.deriveKey(params, ours, { name: "AES-GCM", length: 100 }, true, ["encrypt"]),
      "OperationError",
    );
    await rejectsWith(
      subtle.deriveKey(params, ours, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
      "NotSupportedError",
    );
  });
});

describe("AES-GCM", () => {
  test("GCM specification test case 2 (AES-128)", async () => {
    const key = await subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    const out = await subtle.encrypt(
      { name: "AES-GCM", iv: new Uint8Array(12) },
      key,
      new Uint8Array(16),
    );
    expect(toHex(out)).toBe("0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf");
    const back = await subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(12) },
      key,
      new Uint8Array(out),
    );
    expect(toHex(back)).toBe("00".repeat(16));
  });

  // SHA-256 of the concatenated ciphertexts Node makes in the test below, by key length.
  const nodeCiphertextDigests: Record<number, string> = {
    128: "90327b96f0f1d2b404ec08ec49223f9c3a087847f849e79255693af834a07c31",
    192: "839cfb994bfc4b3a77f0d0f325929c855efd2f36f78159e63885ebbf3dbd3c50",
    256: "e946a485838ed75521d3792128a29eb39840fee246eca18ac9382a847953f987",
  };
  for (const length of [128, 192, 256]) {
    test(`AES-${length} matches Node for IV lengths and tag lengths`, async () => {
      const generated = await subtle.generateKey({ name: "AES-GCM", length }, true, ["encrypt"]);
      expect(generated.algorithm).toEqual({ name: "AES-GCM", length });
      expect((await subtle.exportKey("jwk", generated)).alg).toBe(`A${length}GCM`);

      const keyBytes = new Uint8Array(length / 8).map((_, i) => i + length);
      const key = await subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt", "decrypt"]);
      const plaintext = utf8("The quick brown fox jumps over the lazy dog".repeat(3));
      const ciphertexts: Uint8Array[] = [];
      for (const ivLength of [12, 16, 32]) {
        for (const tagLength of [32, 64, 96, 104, 112, 120, 128]) {
          const params = {
            name: "AES-GCM",
            iv: new Uint8Array(ivLength).fill(ivLength),
            additionalData: utf8("aad"),
            tagLength,
          };
          const ct = new Uint8Array(await subtle.encrypt(params, key, plaintext));
          expect(ct.byteLength).toBe(plaintext.length + tagLength / 8);
          expect(toHex(await subtle.decrypt(params, key, ct))).toBe(toHex(plaintext));
          ciphertexts.push(ct);
        }
      }

      const all = new Uint8Array(ciphertexts.reduce((sum, ct) => sum + ct.length, 0));
      let offset = 0;
      for (const ct of ciphertexts) {
        all.set(ct, offset);
        offset += ct.length;
      }
      expect(toHex(await subtle.digest("SHA-256", all))).toBe(nodeCiphertextDigests[length]);
    });
  }

  test("other IV lengths", async () => {
    const key = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, [
      "encrypt",
      "decrypt",
    ]);
    for (const ivLength of [8, 60]) {
      const params = { name: "AES-GCM", iv: new Uint8Array(ivLength) };
      const ciphertext = await subtle.encrypt(params, key, utf8("x"));
      expect(toHex(await subtle.decrypt(params, key, ciphertext))).toBe(toHex(utf8("x")));
    }
    const empty = { name: "AES-GCM", iv: new Uint8Array(0) };
    await rejectsWith(subtle.encrypt(empty, key, utf8("x")), "OperationError");
  });

  test("failures", async () => {
    const key = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const params = { name: "AES-GCM", iv: new Uint8Array(12) };
    const ct = new Uint8Array(await subtle.encrypt(params, key, utf8("hello")));
    ct[0] ^= 1;
    await rejectsWith(subtle.decrypt(params, key, ct), "OperationError");
    await rejectsWith(subtle.decrypt(params, key, new Uint8Array(4)), "OperationError");
    await rejectsWith(
      subtle.encrypt({ ...params, tagLength: 100 }, key, utf8("x")),
      "OperationError",
    );
    await rejectsWith(subtle.encrypt({ name: "AES-GCM" }, key, utf8("x")), "TypeError");
    await rejectsWith(subtle.exportKey("raw", key), "InvalidAccessError");
    await rejectsWith(
      subtle.generateKey({ name: "AES-GCM", length: 100 }, false, ["encrypt"]),
      "OperationError",
    );
    await rejectsWith(
      subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["sign"]),
      "SyntaxError",
    );
    await rejectsWith(
      subtle.generateKey({ name: "AES-GCM", length: 128 }, false, []),
      "SyntaxError",
    );
    await rejectsWith(
      subtle.importKey("raw", new Uint8Array(15), "AES-GCM", false, ["encrypt"]),
      "DataError",
    );
    await rejectsWith(
      subtle.generateKey({ name: "AES-CBC", length: 128 }, false, ["encrypt"]),
      "NotSupportedError",
    );
  });

  test("an encrypt-only key cannot decrypt", async () => {
    const key = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt"]);
    await rejectsWith(
      subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, key, new Uint8Array(32)),
      "InvalidAccessError",
    );
    const hmac = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    await rejectsWith(
      subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, hmac, new Uint8Array(1)),
      "InvalidAccessError",
    );
  });
});

describe("ECDSA", () => {
  // Key pairs Node generated, and Node's signatures of "message" with them.
  const nodeKeys: Record<
    string,
    { d: string; x: string; y: string; signatures: Record<string, string> }
  > = {
    "P-256": {
      d: "uslGpY4b7e4a5zgAhyYj_ci5h0A00fPKKRP17S_pVss",
      x: "pOdrGjB-a6btS82fSEHjZDoa-eb56MuqWkQz4mjRyhI",
      y: "gLC2m53FeYyX1vvSvdkF88WjRBPIH50LfXLzp3OoDhU",
      signatures: {
        "SHA-1":
          "665d67d5fa29a206a2d2e05b8edeb1fd3bb189424adc1429c2845c97d8c1ac6b40148c01d1c35f084182a7ccfb2d5c031b2339e6f7786376248a4f18bd8380b8",
        "SHA-256":
          "7095a7fe1e7bd616f5d40a3d3c18d70c22394678466595355a6ac367ffa0abea3fdda67f986640b1c39dd987c5e9bfc01c7bdc7f138c613c9f3ffca27301cfe6",
        "SHA-384":
          "31b5565da3db692efe8bafe83bff8aaa329cb929db3b297444298df7b62d7da299d4e12cc97db5468210ac8dbcc7c7d8706ca58d45772cfe7d5eb53e1cc6ad13",
        "SHA-512":
          "cee7752e505687b8a2d80983e0c3b166333f8f6b724e1af7b9bd2500ae69c6b4062806007b123e9d0c02f528898981335bba17aff39540abded488aaca6f0a64",
      },
    },
    "P-384": {
      d: "8_Q_Hyaned7KvQjLryPBfdHVE0X24jSMUTd_N-xOs0hjUpkCJ8kQWDRvsfvWmHQm",
      x: "i7G22f8TUE_ZT5dgU9E-_aAO3bLLlFZtDmpNEbuy_BkQ8T4RdLKgqQTWfZfRk72H",
      y: "RJTfPrKOvh9jEVpYK1rqEC2pA-yVoL6RIfsR53qH0Ne0SkBnKnpjmLZrNSOC7Ds3",
      signatures: {
        "SHA-1":
          "edb53c420e2fdf259957e6933ff38c56290b461f75b19acdccb3c375c1862c773036d79abb4e959b6cd302466f5a7b8f93cb193ca5e3f35c1f3fb1e8246964b3454b0213b5b9032000c520663cc91aa73d06f4ad31ae6e04eba50e65a0926e65",
        "SHA-256":
          "f3af5907e371631a486155894a012c2cd616b1d0b681c43c784a0ba0886b4ba5768986dcbb886b217494e15b3d63ccdf5ff28a8972fcd9d3540c5ea14a73507b7ea79055a909c7d11b95c7552edea8f96ada05458635d721a733493b794f4424",
        "SHA-384":
          "11d38234db4f6a20e7efdf85807dfdc25b83ba248ec7b9ea1dcc01015bd649479986ca8b3a119de34aa138d3f70225a0c7d672035445cf04032a91b02010730f98af3f9b25eff1445a4d2fa24eb41930fe04e86241cea210d866808afcdeb15d",
        "SHA-512":
          "004bd30f0c246b0d8b318afa01db40c198767e39f0242576887780cacd446c2caa32e704cbde75882fea56d3fa5fda3bd7cfee8ea0de9bea6afac6c06060e6d38e8dc06a39873393e47e88600f2c1eb32cec9166ed8d0a5f6992a49e19c1c03c",
      },
    },
  };

  for (const namedCurve of ["P-256", "P-384"]) {
    const nodeKey = nodeKeys[namedCurve];
    const nodePublicJwk: JsonWebKey = { kty: "EC", crv: namedCurve, x: nodeKey.x, y: nodeKey.y };
    const nodePrivateJwk: JsonWebKey = { ...nodePublicJwk, d: nodeKey.d };

    for (const hash of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
      test(`${namedCurve} with ${hash}: our signatures verify, and so do Node's`, async () => {
        const pair = await subtle.generateKey({ name: "ECDSA", namedCurve }, true, [
          "sign",
          "verify",
        ]);
        expect(pair.privateKey.algorithm).toEqual({ name: "ECDSA", namedCurve });
        expect(pair.publicKey.usages).toEqual(["verify"]);
        expect(pair.privateKey.usages).toEqual(["sign"]);
        expect(pair.publicKey.extractable).toBe(true);
        const data = utf8("message");
        const signature = await subtle.sign({ name: "ECDSA", hash }, pair.privateKey, data);
        expect(signature.byteLength).toBe(namedCurve === "P-256" ? 64 : 96);

        // Our signature verifies with the public key exported and imported raw.
        const rawPublic = await subtle.importKey(
          "raw",
          await subtle.exportKey("raw", pair.publicKey),
          { name: "ECDSA", namedCurve },
          true,
          ["verify"],
        );
        expect(
          await subtle.verify({ name: "ECDSA", hash }, rawPublic, new Uint8Array(signature), data),
        ).toBe(true);

        // Node's signature verifies with Node's public key.
        const nodeSignature = hex(nodeKey.signatures[hash]);
        const ourPublic = await subtle.importKey(
          "jwk",
          nodePublicJwk,
          { name: "ECDSA", namedCurve },
          true,
          ["verify"],
        );
        expect(await subtle.verify({ name: "ECDSA", hash }, ourPublic, nodeSignature, data)).toBe(
          true,
        );
        expect(
          await subtle.verify({ name: "ECDSA", hash }, ourPublic, nodeSignature, utf8("other")),
        ).toBe(false);
        expect(
          await subtle.verify({ name: "ECDSA", hash }, ourPublic, new Uint8Array(10), data),
        ).toBe(false);

        // Node's private key imported into ours signs verifiably.
        const ourPrivate = await subtle.importKey(
          "jwk",
          nodePrivateJwk,
          { name: "ECDSA", namedCurve },
          false,
          ["sign"],
        );
        const ourSignature = await subtle.sign({ name: "ECDSA", hash }, ourPrivate, data);
        expect(
          await subtle.verify(
            { name: "ECDSA", hash },
            ourPublic,
            new Uint8Array(ourSignature),
            data,
          ),
        ).toBe(true);
      });
    }

    // The invalid signatures of WPT's sign_verify/ecdsa_vectors.js, which can't run here: it needs
    // `structuredClone` and the `spki` and `pkcs8` formats.
    test(`${namedCurve} rejects malformed signatures and other hashes`, async () => {
      const alg = { name: "ECDSA", namedCurve };
      const key = await subtle.importKey("jwk", nodePublicJwk, alg, true, ["verify"]);
      const data = utf8("message");
      const hashes = Object.keys(nodeKey.signatures);
      for (const hash of hashes) {
        const valid = hex(nodeKey.signatures[hash]);
        const half = valid.length / 2;
        const invalid = [
          valid.slice(0, -1),
          new Uint8Array([0, ...valid.slice(0, half), 0, ...valid.slice(half)]),
          new Uint8Array(0),
          new Uint8Array(valid.length),
        ];
        for (const signature of invalid) {
          expect(await subtle.verify({ name: "ECDSA", hash }, key, signature, data)).toBe(false);
        }
        for (const other of hashes) {
          expect(await subtle.verify({ name: "ECDSA", hash: other }, key, valid, data)).toBe(
            other === hash,
          );
        }
      }
    });

    test(`${namedCurve} jwk export round-trips and matches Node's key`, async () => {
      const pair = await subtle.generateKey({ name: "ECDSA", namedCurve }, true, [
        "sign",
        "verify",
      ]);
      const jwk = await subtle.exportKey("jwk", pair.privateKey);
      expect(jwk.kty).toBe("EC");
      expect(jwk.crv).toBe(namedCurve);
      expect(jwk.d).toBeDefined();
      const reimported = await subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve }, true, [
        "sign",
      ]);
      expect(normalJwk(await subtle.exportKey("jwk", reimported))).toEqual(normalJwk(jwk));
      const publicJwk = await subtle.exportKey("jwk", pair.publicKey);
      expect(publicJwk.d).toBeUndefined();
      expect(publicJwk.x).toBe(jwk.x);
      await rejectsWith(subtle.exportKey("raw", pair.privateKey), "InvalidAccessError");

      const fromNode = await subtle.importKey(
        "jwk",
        nodePrivateJwk,
        { name: "ECDSA", namedCurve },
        true,
        ["sign"],
      );
      expect(await subtle.exportKey("jwk", fromNode)).toMatchObject(nodePrivateJwk);
    });
  }

  test("RFC 6979 A.2.5: the P-256 key and its SHA-256 signature", async () => {
    const publicJwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: b64url(hex("60fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb6")),
      y: b64url(hex("7903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299")),
    };
    const privateJwk: JsonWebKey = {
      ...publicJwk,
      d: b64url(hex("c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721")),
    };
    const curve = { name: "ECDSA", namedCurve: "P-256" };
    const algorithm = { name: "ECDSA", hash: "SHA-256" };
    const publicKey = await subtle.importKey("jwk", publicJwk, curve, true, ["verify"]);
    const known = hex(
      "efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716" +
        "f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8",
    );
    expect(await subtle.verify(algorithm, publicKey, known, utf8("sample"))).toBe(true);
    expect(await subtle.verify(algorithm, publicKey, known, utf8("simple"))).toBe(false);

    // The host may choose its nonces, so a new signature is only checked against the key.
    const privateKey = await subtle.importKey("jwk", privateJwk, curve, false, ["sign"]);
    const signature = await subtle.sign(algorithm, privateKey, utf8("sample"));
    expect(signature.byteLength).toBe(64);
    expect(await subtle.verify(algorithm, publicKey, signature, utf8("sample"))).toBe(true);
  });

  test("import checks", async () => {
    const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const jwk = await subtle.exportKey("jwk", pair.privateKey);
    const alg = { name: "ECDSA", namedCurve: "P-256" };
    await rejectsWith(
      subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-384" }, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("jwk", { ...jwk, alg: "ES384" }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(subtle.importKey("jwk", jwk, alg, false, ["verify"]), "SyntaxError");
    await rejectsWith(
      subtle.importKey("jwk", { ...jwk, x: jwk.y }, alg, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("raw", new Uint8Array(65), alg, true, ["verify"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("spki", new Uint8Array(65), alg, true, ["verify"]),
      "NotSupportedError",
    );
    await rejectsWith(
      subtle.generateKey({ name: "ECDSA", namedCurve: "P-521" }, true, ["sign"]),
      "NotSupportedError",
    );
    await rejectsWith(subtle.sign({ name: "ECDSA" }, pair.privateKey, utf8("x")), "TypeError");
    await rejectsWith(
      subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, utf8("x")),
      "InvalidAccessError",
    );
  });
});

describe("Ed25519", () => {
  // RFC 8032 section 7.1, test 2.
  const secret = hex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");
  const publicBytes = hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
  const message = hex("72");
  const expected =
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00";

  test("RFC 8032 test 2", async () => {
    const jwk: JsonWebKey = {
      kty: "OKP",
      crv: "Ed25519",
      d: b64url(secret),
      x: b64url(publicBytes),
    };
    const privateKey = await subtle.importKey("jwk", jwk, "Ed25519", true, ["sign"]);
    expect(privateKey.algorithm).toEqual({ name: "Ed25519" });
    expect(toHex(await subtle.sign("Ed25519", privateKey, message))).toBe(expected);
    const publicKey = await subtle.importKey("raw", publicBytes, "Ed25519", true, ["verify"]);
    expect(await subtle.verify("Ed25519", publicKey, hex(expected), message)).toBe(true);
    expect(await subtle.verify("Ed25519", publicKey, hex(expected), utf8("x"))).toBe(false);
    const exported = await subtle.exportKey("jwk", privateKey);
    expect(exported).toMatchObject({
      kty: "OKP",
      crv: "Ed25519",
      alg: "Ed25519",
      d: jwk.d,
      x: jwk.x,
      ext: true,
      key_ops: ["sign"],
    });
    await rejectsWith(
      subtle.importKey("jwk", { ...jwk, x: b64url(new Uint8Array(32)) }, "Ed25519", true, ["sign"]),
      "DataError",
    );
  });

  test("round-trips keys and signs deterministically", async () => {
    const pair = await subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const data = utf8("hello");
    const signature = await subtle.sign("Ed25519", pair.privateKey, data);
    const rawPublic = await subtle.importKey(
      "raw",
      await subtle.exportKey("raw", pair.publicKey),
      "Ed25519",
      true,
      ["verify"],
    );
    expect(await subtle.verify("Ed25519", rawPublic, new Uint8Array(signature), data)).toBe(true);
    expect(await subtle.verify("Ed25519", rawPublic, new Uint8Array(signature), utf8("x"))).toBe(
      false,
    );

    // Ed25519 signatures are deterministic, so a reimported private key signs identically.
    const jwkPrivate = await subtle.importKey(
      "jwk",
      await subtle.exportKey("jwk", pair.privateKey),
      "Ed25519",
      true,
      ["sign"],
    );
    expect(toHex(await subtle.sign("Ed25519", jwkPrivate, data))).toBe(toHex(signature));
  });

  test("small-order public keys never verify", async () => {
    // The identity point (y = 1).
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const key = await subtle.importKey("raw", identity, "Ed25519", true, ["verify"]);
    const signature = new Uint8Array(64);
    signature.set(identity);
    expect(await subtle.verify("Ed25519", key, signature, utf8(""))).toBe(false);
  });
});

describe("X25519", () => {
  // RFC 7748 section 6.1.
  const alicePrivate = hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const alicePublic = hex("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
  const bobPublic = hex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
  const shared = "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742";

  test("RFC 7748 section 6.1", async () => {
    const jwk: JsonWebKey = {
      kty: "OKP",
      crv: "X25519",
      d: b64url(alicePrivate),
      x: b64url(alicePublic),
    };
    const privateKey = await subtle.importKey("jwk", jwk, "X25519", false, ["deriveBits"]);
    const publicKey = await subtle.importKey("raw", bobPublic, "X25519", true, []);
    expect(publicKey.usages).toEqual([]);
    expect(toHex(await subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey))).toBe(
      shared,
    );
    expect(
      toHex(await subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey, 128)),
    ).toBe(shared.slice(0, 32));
    expect(
      toHex(await subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey, 12)),
    ).toBe("4a50");
    await rejectsWith(
      subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey, 264),
      "OperationError",
    );
    await rejectsWith(
      subtle.deriveBits({ name: "X25519", public: privateKey }, privateKey),
      "InvalidAccessError",
    );
    await rejectsWith(
      subtle.importKey("raw", bobPublic, "X25519", true, ["deriveBits"]),
      "SyntaxError",
    );
  });

  test("an all-zero shared secret is an OperationError", async () => {
    const pair = await subtle.generateKey("X25519", false, ["deriveBits"]);
    const lowOrder = await subtle.importKey("raw", new Uint8Array(32), "X25519", true, []);
    await rejectsWith(
      subtle.deriveBits({ name: "X25519", public: lowOrder }, pair.privateKey),
      "OperationError",
    );
  });

  test("both sides derive the same secret, and derive AES keys", async () => {
    const ours = await subtle.generateKey("X25519", true, ["deriveBits", "deriveKey"]);
    expect(ours.publicKey.usages).toEqual([]);
    const theirs = await subtle.generateKey("X25519", true, ["deriveBits"]);
    const theirPublic = await subtle.importKey(
      "jwk",
      await subtle.exportKey("jwk", theirs.publicKey),
      "X25519",
      true,
      [],
    );
    const ourPublic = await subtle.importKey(
      "raw",
      await subtle.exportKey("raw", ours.publicKey),
      "X25519",
      true,
      [],
    );
    const a = await subtle.deriveBits(
      { name: "X25519", public: theirPublic },
      ours.privateKey,
      256,
    );
    const b = await subtle.deriveBits(
      { name: "X25519", public: ourPublic },
      theirs.privateKey,
      256,
    );
    expect(toHex(a)).toBe(toHex(b));

    const aes = await subtle.deriveKey(
      { name: "X25519", public: theirPublic },
      ours.privateKey,
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt"],
    );
    expect(toHex(await subtle.exportKey("raw", aes))).toBe(toHex(a));

    const jwk = await subtle.exportKey("jwk", ours.privateKey);
    expect(jwk).toMatchObject({ kty: "OKP", crv: "X25519" });
    expect(jwk.alg).toBeUndefined();
    const reimported = await subtle.importKey("jwk", jwk, "X25519", true, [
      "deriveBits",
      "deriveKey",
    ]);
    expect(normalJwk(await subtle.exportKey("jwk", reimported))).toEqual(normalJwk(jwk));
  });
});

describe("wrapKey and unwrapKey", () => {
  test("AES-GCM wraps a jwk that decrypts to the key, and unwraps Node's raw wrapping", async () => {
    const wrapping = await subtle.importKey("raw", new Uint8Array(32).fill(5), "AES-GCM", false, [
      "wrapKey",
      "unwrapKey",
      "decrypt",
    ]);
    const hmac = await subtle.importKey(
      "raw",
      new Uint8Array(32).map((_, i) => i),
      { name: "HMAC", hash: "SHA-256" },
      true,
      ["sign"],
    );
    const params = { name: "AES-GCM", iv: new Uint8Array(12).fill(9) };

    const wrapped = await subtle.wrapKey("jwk", hmac, wrapping, params);
    const json = new TextDecoder().decode(
      await subtle.decrypt(params, wrapping, new Uint8Array(wrapped)),
    );
    expect(JSON.parse(json)).toMatchObject(await subtle.exportKey("jwk", hmac));

    const roundTrip = await subtle.unwrapKey(
      "jwk",
      new Uint8Array(wrapped),
      wrapping,
      params,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    expect(roundTrip.extractable).toBe(false);
    expect(roundTrip.algorithm).toEqual(hmac.algorithm);

    // Node's raw wrapping of the same key with the same wrapping key and IV.
    const nodeWrapped = hex(
      "d38827b37be27bdbb7499c25ff30c88d25ced70bc1a0824db58f5097d1d4275f" +
        "13f444f4b8bcba065fad4e568f5e5c4a",
    );
    expect(toHex(await subtle.wrapKey("raw", hmac, wrapping, params))).toBe(toHex(nodeWrapped));
    const fromNode = await subtle.unwrapKey(
      "raw",
      nodeWrapped,
      wrapping,
      params,
      { name: "HMAC", hash: "SHA-256" },
      true,
      ["sign"],
    );
    expect(toHex(await subtle.exportKey("raw", fromNode))).toBe(
      toHex(await subtle.exportKey("raw", hmac)),
    );
  });

  test("checks", async () => {
    const wrapping = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt"]);
    const key = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const params = { name: "AES-GCM", iv: new Uint8Array(12) };
    await rejectsWith(subtle.wrapKey("raw", key, wrapping, params), "InvalidAccessError");
    const good = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["wrapKey"]);
    await rejectsWith(subtle.wrapKey("raw", key, good, params), "InvalidAccessError");
  });
});

describe("CryptoKey and argument checks", () => {
  test("missing required arguments throw or reject with TypeError", async () => {
    const call = (method: string, ...args: unknown[]): Promise<unknown> =>
      Reflect.apply(Reflect.get(subtle, method), subtle, args);
    const key = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    const required: [string, unknown[]][] = [
      ["digest", ["SHA-256", utf8("x")]],
      ["encrypt", ["AES-GCM", key, utf8("x")]],
      ["decrypt", ["AES-GCM", key, utf8("x")]],
      ["sign", ["HMAC", key, utf8("x")]],
      ["verify", ["HMAC", key, utf8("x"), utf8("x")]],
      ["generateKey", ["Ed25519", false, ["sign"]]],
      ["deriveKey", ["HKDF", key, "AES-GCM", false, ["encrypt"]]],
      ["deriveBits", ["HKDF", key]],
      ["importKey", ["raw", utf8("x"), "HMAC", false, ["sign"]]],
      ["exportKey", ["raw", key]],
      ["wrapKey", ["raw", key, key, "AES-GCM"]],
      ["unwrapKey", ["raw", utf8("x"), key, "AES-GCM", "HMAC", false, ["sign"]]],
    ];
    for (const [method, args] of required) {
      const promise = call(method, ...args.slice(0, -1));
      expect(promise).toBeInstanceOf(Promise);
      await expect(promise).rejects.toThrow(
        `Failed to execute '${method}' on 'SubtleCrypto': ${args.length} arguments required`,
      );
    }
    expect(() => Reflect.apply(crypto.getRandomValues, crypto, [])).toThrow(
      "Failed to execute 'getRandomValues' on 'Crypto': 1 argument required, but only 0 present.",
    );
  });

  test("getRandomValues rejects views of shared memory", () => {
    if (typeof SharedArrayBuffer === "undefined") {
      return;
    }
    const shared = new Uint8Array(new SharedArrayBuffer(8));
    expect(() => crypto.getRandomValues(shared)).toThrow(TypeError);
    expect(shared).toEqual(new Uint8Array(8));
  });

  test("symbols and bigints are rejected where WebIDL rejects them", async () => {
    await rejectsWith(subtle.digest(Symbol() as never, utf8("x")), "TypeError");
    await rejectsWith(subtle.digest({ name: Symbol() } as never, utf8("x")), "TypeError");
    await rejectsWith(
      subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, [Symbol() as never]),
      "TypeError",
    );
    await rejectsWith(
      subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256n as never }, false, ["sign"]),
      "TypeError",
    );
    await rejectsWith(
      subtle.generateKey({ name: "ECDSA", namedCurve: Symbol() as never }, false, ["sign"]),
      "TypeError",
    );
    const key = await subtle.importKey("raw", utf8("secret"), "HKDF", false, ["deriveBits"]);
    const params = { name: "HKDF", hash: "SHA-256", salt: utf8(""), info: utf8("") };
    await rejectsWith(subtle.deriveBits(params, key, 256n as never), "TypeError");
  });

  test("usages accept any iterable", async () => {
    const key = await subtle.generateKey(
      { name: "HMAC", hash: "SHA-1" },
      false,
      new Set<KeyUsage>(["verify", "sign"]),
    );
    expect(key.usages).toEqual(["sign", "verify"]);
    await rejectsWith(
      subtle.generateKey({ name: "HMAC", hash: "SHA-1" }, false, 5 as never),
      "TypeError",
    );
  });

  test("the algorithm and usages objects don't affect the key's internal slots", async () => {
    const key = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["verify"]);
    key.usages.push("sign");
    (key.algorithm as HmacKeyAlgorithm).hash.name = "SHA-1";
    expect(key.usages).toEqual(["verify", "sign"]);
    await rejectsWith(subtle.sign("HMAC", key, utf8("x")), "InvalidAccessError");
    expect((await subtle.exportKey("jwk", key)).alg).toBe("HS256");
  });

  test("algorithm identifiers that aren't objects are converted to strings", async () => {
    await rejectsWith(subtle.digest(5 as never, utf8("x")), "NotSupportedError");
    await rejectsWith(subtle.digest(null as never, utf8("x")), "NotSupportedError");
    // An object is read as an `Algorithm` dictionary, never converted to a string.
    await rejectsWith(
      subtle.digest({ toString: (): string => "SHA-256" } as never, utf8("x")),
      "TypeError",
    );
  });

  test("exportKey and generateKey accept formats and algorithms held in variables", async () => {
    const format: "raw" | "jwk" = "jwk";
    const algorithm: string = "Ed25519";
    const generated = await subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const pair = generated as CryptoKeyPair;
    const exported = await subtle.exportKey(format, pair.publicKey);
    expect(exported).toMatchObject({ kty: "OKP", crv: "Ed25519" });
  });

  test("usages are normalized and validated", async () => {
    const usages: KeyUsage[] = ["verify", "sign", "sign"];
    const key = await subtle.generateKey({ name: "HMAC", hash: "SHA-1" }, false, usages);
    expect(key.usages).toEqual(["sign", "verify"]);
    expect(key.algorithm).toBe(key.algorithm);
    await rejectsWith(
      subtle.generateKey({ name: "HMAC", hash: "SHA-1" }, false, ["bogus" as KeyUsage]),
      "TypeError",
    );
  });

  test("bad identifiers and key data", async () => {
    await rejectsWith(subtle.generateKey({ name: "HMAC" } as never, false, ["sign"]), "TypeError");
    await rejectsWith(
      subtle.generateKey({ name: "HMAC", hash: "SHA-3" }, false, ["sign"]),
      "NotSupportedError",
    );
    await rejectsWith(
      subtle.importKey("jwk", new Uint8Array(4) as never, "AES-GCM", false, ["encrypt"]),
      "TypeError",
    );
    await rejectsWith(
      subtle.importKey("raw", {} as never, "AES-GCM", false, ["encrypt"]),
      "TypeError",
    );
    await rejectsWith(
      subtle.exportKey(
        "pkcs8",
        ((await subtle.generateKey("Ed25519", true, ["sign"])) as CryptoKeyPair).privateKey,
      ),
      "NotSupportedError",
    );
  });

  test("disposeCryptoKey frees the material", async () => {
    const key = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    disposeCryptoKey(key);
    disposeCryptoKey(key);
    await rejectsWith(subtle.sign("HMAC", key, utf8("x")), "InvalidAccessError");
    await rejectsWith(subtle.exportKey("raw", key), "InvalidAccessError");
    expect(() => disposeCryptoKey({} as never)).toThrow(TypeError);
  });
});

describe("string algorithm identifiers", () => {
  test("are normalized as { name }, so missing required members throw TypeError", async () => {
    const bytes = new Uint8Array(32);
    await expect(crypto.subtle.importKey("raw", bytes, "HMAC", false, ["sign"])).rejects.toThrow(
      TypeError,
    );
    await expect(crypto.subtle.generateKey("AES-GCM", false, ["encrypt"])).rejects.toThrow(
      TypeError,
    );
  });
});
