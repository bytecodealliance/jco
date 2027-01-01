/**
 * A component that uses `crypto.subtle`, for `../default-map.ts`: enough of it to show that the
 * host it runs on implements `jco:wintertc/crypto`.
 */
import { expect, test } from "vitest";

import { crypto } from "../../../../src/wintertc/crypto.js";

const subtle = crypto.subtle;
const data = Uint8Array.of(1, 2, 3);

/**
 * Lowercase hexadecimal of some bytes.
 *
 * @param buffer - The bytes.
 * @returns The digits.
 */
function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

test("digest", async () => {
  expect(hex(await subtle.digest("SHA-256", data))).toBe(
    "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
  );
});

test("keys are generated, used and exported", async () => {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const algorithm = { name: "ECDSA", hash: "SHA-256" };
  const signature = await subtle.sign(algorithm, pair.privateKey, data);
  expect(await subtle.verify(algorithm, pair.publicKey, signature, data)).toBe(true);
  expect((await subtle.exportKey("raw", pair.publicKey)).byteLength).toBe(65);
  let refusal = "";
  await subtle.exportKey("jwk", pair.privateKey).catch((error: Error) => {
    refusal = error.name;
  });
  expect(refusal).toBe("InvalidAccessError");
});

test("a derived key encrypts", async () => {
  const password = await subtle.importKey("raw", data, "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: data, iterations: 10 },
    password,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const parameters = { name: "AES-GCM", iv: new Uint8Array(12) };
  const sealed = await subtle.encrypt(parameters, key, data);
  expect(hex(await subtle.decrypt(parameters, key, sealed))).toBe("010203");
});
