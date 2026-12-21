import { describe, expect, test } from "vitest";

import {
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
  sign,
  verify,
} from "../../../../../../src/wasi/0.2.x/node/24.x.x/crypto/index.js";
import { UNSUPPORTED_CODE } from "../../../../../../src/wasi/0.2.x/node/24.x.x/crypto/errors.js";

describe("node:crypto signature and key-object APIs belong to crypto.subtle", () => {
  test.each([
    ["createPrivateKey", createPrivateKey],
    ["createPublicKey", createPublicKey],
    ["createSign", createSign],
    ["createVerify", createVerify],
    ["sign", sign],
    ["verify", verify],
  ])("%s() throws a coded, explicit refusal instead of being silently absent", (_name, fn) => {
    expect(fn).toThrow(expect.objectContaining({ code: UNSUPPORTED_CODE }));
  });
});
