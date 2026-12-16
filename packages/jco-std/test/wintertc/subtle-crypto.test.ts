/**
 * Tests for `SubtleCrypto` and `CryptoKey` over the `jco:wintertc/crypto` component: known-answer
 * vectors from the NIST and RFC test suites, and interoperability checks against Node's own
 * `crypto.subtle` (keys and signatures made on one side are used on the other), which the test
 * component reaches through the driver's Node peer (`component/peer.ts`).
 */
import { describe, expect, test } from "vitest";

import { btoa } from "../../src/wintertc/base64.js";
import { Crypto, crypto } from "../../src/wintertc/crypto.js";
import { DOMException } from "../../src/wintertc/dom-exception.js";
import { TextDecoder, TextEncoder } from "../../src/wintertc/encoding.js";
import { CryptoKey, SubtleCrypto, disposeCryptoKey } from "../../src/wintertc/subtle-crypto.js";
import { nodeSubtle } from "./component/peer-client.js";
import type {
  CryptoKeyPair,
  HmacKeyAlgorithm,
  JsonWebKey,
  KeyUsage,
} from "../../src/wintertc/subtle-crypto.js";

/** Our implementation. */
const subtle = crypto.subtle;

/** Node's implementation, for interoperability checks, called through the driver's Node peer. */
const node = nodeSubtle;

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
 * Strip members Node and we may legitimately order or fill differently, for comparing JWKs.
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
    for (const name of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
      const ours = await subtle.digest(name, data.buffer);
      expect(toHex(ours)).toBe(toHex(await node.digest(name, data)));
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

  test("generated keys have the hash block size and interoperate with Node through jwk", async () => {
    const k = await subtle.generateKey({ name: "HMAC", hash: "SHA-384" }, true, ["sign", "verify"]);
    expect(k.algorithm).toEqual({ name: "HMAC", hash: { name: "SHA-384" }, length: 1024 });
    const jwk = await subtle.exportKey("jwk", k);
    expect(jwk.kty).toBe("oct");
    expect(jwk.alg).toBe("HS384");
    expect(jwk.ext).toBe(true);
    const raw = new Uint8Array(await subtle.exportKey("raw", k));
    expect(raw.length).toBe(128);
    expect(jwk.k).toBe(b64url(raw));

    const nodeKey = await node.importKey(
      "jwk",
      jwk as globalThis.JsonWebKey,
      { name: "HMAC", hash: "SHA-384" },
      true,
      ["sign", "verify"],
    );
    expect(normalJwk(await node.exportKey("jwk", nodeKey))).toEqual(normalJwk(jwk));
    const data = utf8("interop");
    expect(toHex(await subtle.sign("HMAC", k, data))).toBe(
      toHex(await node.sign("HMAC", nodeKey, data)),
    );
  });

  test("imports a Node jwk and honours length", async () => {
    const nodeKey = await node.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, true, [
      "sign",
    ]);
    const jwk = (await node.exportKey("jwk", nodeKey)) as JsonWebKey;
    const ours = await subtle.importKey("jwk", jwk, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    expect((ours.algorithm as HmacKeyAlgorithm).length).toBe(256);
    const data = utf8("x");
    expect(toHex(await subtle.sign("HMAC", ours, data))).toBe(
      toHex(await node.sign("HMAC", nodeKey, data)),
    );

    const raw = new Uint8Array(await node.exportKey("raw", nodeKey));
    const short = await subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256", length: 250 },
      false,
      ["sign"],
    );
    expect((short.algorithm as HmacKeyAlgorithm).length).toBe(250);
    await rejectsWith(
      subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256", length: 248 }, false, ["sign"]),
      "DataError",
    );
    await rejectsWith(
      subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256", length: 264 }, false, ["sign"]),
      "DataError",
    );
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
    const theirs = await node.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
    const derived = await subtle.deriveKey(params, ours, { name: "HMAC", hash: "SHA-256" }, true, [
      "sign",
    ]);
    const nodeDerived = await node.deriveKey(
      params,
      theirs,
      { name: "HMAC", hash: "SHA-256" },
      true,
      ["sign"],
    );
    expect(derived.algorithm).toEqual({ name: "HMAC", hash: { name: "SHA-256" }, length: 512 });
    expect(toHex(await subtle.exportKey("raw", derived))).toBe(
      toHex(await node.exportKey("raw", nodeDerived)),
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
    const theirs = await node.importKey("raw", utf8("secret"), "PBKDF2", false, ["deriveKey"]);
    const derived = await subtle.deriveKey(params, ours, { name: "AES-GCM", length: 256 }, true, [
      "encrypt",
      "decrypt",
    ]);
    const nodeDerived = await node.deriveKey(
      params,
      theirs,
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt"],
    );
    expect(derived.algorithm).toEqual({ name: "AES-GCM", length: 256 });
    expect(toHex(await subtle.exportKey("raw", derived))).toBe(
      toHex(await node.exportKey("raw", nodeDerived)),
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

  for (const length of [128, 192, 256]) {
    test(`AES-${length} interoperates with Node for IV lengths and tag lengths`, async () => {
      const ours = await subtle.generateKey({ name: "AES-GCM", length }, true, [
        "encrypt",
        "decrypt",
      ]);
      expect(ours.algorithm).toEqual({ name: "AES-GCM", length });
      const jwk = await subtle.exportKey("jwk", ours);
      expect(jwk.alg).toBe(`A${length}GCM`);
      const theirs = await node.importKey("jwk", jwk as globalThis.JsonWebKey, "AES-GCM", true, [
        "encrypt",
        "decrypt",
      ]);
      const plaintext = utf8("The quick brown fox jumps over the lazy dog".repeat(3));
      for (const ivLength of [12, 16, 60]) {
        for (const tagLength of [32, 64, 96, 104, 112, 120, 128]) {
          const params = {
            name: "AES-GCM",
            iv: new Uint8Array(ivLength).fill(ivLength),
            additionalData: utf8("aad"),
            tagLength,
          };
          const ct = await subtle.encrypt(params, ours, plaintext);
          expect(ct.byteLength).toBe(plaintext.length + tagLength / 8);
          expect(toHex(ct)).toBe(toHex(await node.encrypt(params, theirs, plaintext)));
          expect(toHex(await subtle.decrypt(params, ours, new Uint8Array(ct)))).toBe(
            toHex(plaintext),
          );
        }
      }
    });
  }

  test("short IVs round-trip (Node rejects IVs under 12 bytes)", async () => {
    const key = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, [
      "encrypt",
      "decrypt",
    ]);
    for (const ivLength of [1, 8]) {
      const params = { name: "AES-GCM", iv: new Uint8Array(ivLength).fill(3), tagLength: 96 };
      const ct = await subtle.encrypt(params, key, utf8("short iv"));
      expect(new TextDecoder().decode(await subtle.decrypt(params, key, new Uint8Array(ct)))).toBe(
        "short iv",
      );
    }
    await rejectsWith(
      subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(0) }, key, utf8("x")),
      "OperationError",
    );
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
  for (const namedCurve of ["P-256", "P-384"]) {
    for (const hash of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
      test(`${namedCurve} with ${hash}: our signatures verify in Node and Node's in ours`, async () => {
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

        const nodePublic = await node.importKey(
          "raw",
          await subtle.exportKey("raw", pair.publicKey),
          { name: "ECDSA", namedCurve },
          true,
          ["verify"],
        );
        expect(await node.verify({ name: "ECDSA", hash }, nodePublic, signature, data)).toBe(true);

        const nodePair = await node.generateKey({ name: "ECDSA", namedCurve }, true, [
          "sign",
          "verify",
        ]);
        const nodeSignature = await node.sign({ name: "ECDSA", hash }, nodePair.privateKey, data);
        const ourPublic = await subtle.importKey(
          "jwk",
          (await node.exportKey("jwk", nodePair.publicKey)) as JsonWebKey,
          { name: "ECDSA", namedCurve },
          true,
          ["verify"],
        );
        expect(
          await subtle.verify(
            { name: "ECDSA", hash },
            ourPublic,
            new Uint8Array(nodeSignature),
            data,
          ),
        ).toBe(true);
        expect(
          await subtle.verify(
            { name: "ECDSA", hash },
            ourPublic,
            new Uint8Array(nodeSignature),
            utf8("other"),
          ),
        ).toBe(false);
        expect(
          await subtle.verify({ name: "ECDSA", hash }, ourPublic, new Uint8Array(10), data),
        ).toBe(false);

        // A Node private key imported into ours signs verifiably.
        const ourPrivate = await subtle.importKey(
          "jwk",
          (await node.exportKey("jwk", nodePair.privateKey)) as JsonWebKey,
          { name: "ECDSA", namedCurve },
          false,
          ["sign"],
        );
        const ourSignature = await subtle.sign({ name: "ECDSA", hash }, ourPrivate, data);
        expect(
          await node.verify({ name: "ECDSA", hash }, nodePair.publicKey, ourSignature, data),
        ).toBe(true);
      });
    }

    test(`${namedCurve} jwk export matches Node's after a round trip`, async () => {
      const pair = await subtle.generateKey({ name: "ECDSA", namedCurve }, true, [
        "sign",
        "verify",
      ]);
      const jwk = await subtle.exportKey("jwk", pair.privateKey);
      expect(jwk.kty).toBe("EC");
      expect(jwk.crv).toBe(namedCurve);
      expect(jwk.d).toBeDefined();
      const theirs = await node.importKey(
        "jwk",
        jwk as globalThis.JsonWebKey,
        { name: "ECDSA", namedCurve },
        true,
        ["sign"],
      );
      expect(normalJwk(await node.exportKey("jwk", theirs))).toEqual(normalJwk(jwk));
      const publicJwk = await subtle.exportKey("jwk", pair.publicKey);
      expect(publicJwk.d).toBeUndefined();
      expect(publicJwk.x).toBe(jwk.x);
      await rejectsWith(subtle.exportKey("raw", pair.privateKey), "InvalidAccessError");
    });
  }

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

  test("interoperates with Node", async () => {
    const pair = await subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const data = utf8("hello");
    const signature = await subtle.sign("Ed25519", pair.privateKey, data);
    const theirs = await node.importKey(
      "raw",
      await subtle.exportKey("raw", pair.publicKey),
      "Ed25519",
      true,
      ["verify"],
    );
    expect(await node.verify("Ed25519", theirs, signature, data)).toBe(true);
    const nodePrivate = await node.importKey(
      "jwk",
      (await subtle.exportKey("jwk", pair.privateKey)) as globalThis.JsonWebKey,
      "Ed25519",
      true,
      ["sign"],
    );
    expect(toHex(await node.sign("Ed25519", nodePrivate, data))).toBe(toHex(signature));

    const nodePair = (await node.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as globalThis.CryptoKeyPair;
    const nodeSignature = await node.sign("Ed25519", nodePair.privateKey, data);
    const ourPublic = await subtle.importKey(
      "jwk",
      (await node.exportKey("jwk", nodePair.publicKey)) as JsonWebKey,
      "Ed25519",
      true,
      ["verify"],
    );
    expect(await subtle.verify("Ed25519", ourPublic, new Uint8Array(nodeSignature), data)).toBe(
      true,
    );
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

  test("interoperates with Node, and derives AES keys", async () => {
    const ours = await subtle.generateKey("X25519", true, ["deriveBits", "deriveKey"]);
    expect(ours.publicKey.usages).toEqual([]);
    const theirs = (await node.generateKey("X25519", true, [
      "deriveBits",
    ])) as globalThis.CryptoKeyPair;
    const theirPublic = await subtle.importKey(
      "jwk",
      (await node.exportKey("jwk", theirs.publicKey)) as JsonWebKey,
      "X25519",
      true,
      [],
    );
    const ourPublic = await node.importKey(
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
    const b = await node.deriveBits({ name: "X25519", public: ourPublic }, theirs.privateKey, 256);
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
    const reimported = await node.importKey("jwk", jwk as globalThis.JsonWebKey, "X25519", true, [
      "deriveBits",
      "deriveKey",
    ]);
    expect(normalJwk(await node.exportKey("jwk", reimported))).toEqual(normalJwk(jwk));
  });
});

describe("wrapKey and unwrapKey", () => {
  test("AES-GCM wraps a jwk that Node unwraps, and unwraps Node's raw wrapping", async () => {
    const wrapping = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
      "wrapKey",
      "unwrapKey",
    ]);
    const nodeWrapping = await node.importKey(
      "raw",
      await subtle.exportKey("raw", wrapping),
      "AES-GCM",
      false,
      ["wrapKey", "unwrapKey"],
    );
    const hmac = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    const params = { name: "AES-GCM", iv: new Uint8Array(12).fill(9) };

    const wrapped = await subtle.wrapKey("jwk", hmac, wrapping, params);
    const unwrappedInNode = await node.unwrapKey(
      "jwk",
      wrapped,
      nodeWrapping,
      params,
      { name: "HMAC", hash: "SHA-256" },
      true,
      ["sign"],
    );
    expect(toHex(await node.exportKey("raw", unwrappedInNode))).toBe(
      toHex(await subtle.exportKey("raw", hmac)),
    );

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

    const nodeWrapped = await node.wrapKey("raw", unwrappedInNode, nodeWrapping, params);
    const fromNode = await subtle.unwrapKey(
      "raw",
      new Uint8Array(nodeWrapped),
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
