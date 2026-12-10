/* The crypto primitives, checked against published vectors rather than
 * against themselves. */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  fromHex,
  hmacHex,
  pbkdf2Hex,
  randomHex,
  sha256Hex,
  timingSafeEqualHex,
  toHex,
} from "../../functions/lib/crypto.ts";
import { resetIsolateState } from "./helpers.ts";

beforeEach(resetIsolateState);

test("hex round-trips and rejects malformed input", () => {
  const bytes = new Uint8Array([0, 1, 15, 16, 255]);
  assert.equal(toHex(bytes), "00010f10ff");
  assert.deepEqual(fromHex("00010f10ff"), bytes);

  assert.throws(() => fromHex(""), "empty");
  assert.throws(() => fromHex("abc"), "odd length");
  assert.throws(() => fromHex("zz"), "non-hex");
  assert.throws(() => fromHex(42 as unknown as string), "non-string");
});

test("randomHex returns the requested number of random bytes", () => {
  const a = randomHex(16);
  const b = randomHex(16);
  assert.equal(a.length, 32);
  assert.equal(b.length, 32);
  assert.notEqual(a, b, "two draws must not collide");
  assert.match(a, /^[0-9a-f]{32}$/);
});

test("PBKDF2-HMAC-SHA-256 matches the published test vectors", async () => {
  // RFC-style vectors for PBKDF2-HMAC-SHA-256, password "password", salt
  // "salt" (hex 73616c74). Any drift in the derivation shows up here.
  assert.equal(
    await pbkdf2Hex("password", "73616c74", 1),
    "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
  );
  assert.equal(
    await pbkdf2Hex("password", "73616c74", 2),
    "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43",
  );
});

test("PBKDF2 is deterministic and sensitive to every input", async () => {
  const base = await pbkdf2Hex("hunter2", "00112233445566778899aabbccddeeff", 1000);
  assert.equal(base, await pbkdf2Hex("hunter2", "00112233445566778899aabbccddeeff", 1000));
  assert.notEqual(base, await pbkdf2Hex("hunter3", "00112233445566778899aabbccddeeff", 1000));
  assert.notEqual(base, await pbkdf2Hex("hunter2", "ffeeddccbbaa99887766554433221100", 1000));
  assert.notEqual(base, await pbkdf2Hex("hunter2", "00112233445566778899aabbccddeeff", 1001));
  assert.equal(base.length, 64, "32 bytes of output");
});

test("PBKDF2 refuses a nonsensical iteration count", async () => {
  await assert.rejects(() => pbkdf2Hex("x", "00", 0), /positive integer/);
  await assert.rejects(() => pbkdf2Hex("x", "00", 1.5), /positive integer/);
});

test("timingSafeEqualHex compares whole strings without an early exit", () => {
  assert.equal(timingSafeEqualHex("abc123", "abc123"), true);
  assert.equal(timingSafeEqualHex("abc123", "abc124"), false);
  assert.equal(timingSafeEqualHex("abc123", "abc12"), false, "different lengths");
  assert.equal(timingSafeEqualHex(null, "abc123"), false);
  assert.equal(timingSafeEqualHex("abc123", undefined), false);
});

test("hmacHex and sha256Hex are stable and keyed correctly", async () => {
  // RFC 4231 case 2 for HMAC-SHA-256: key "Jefe", data "what do ya want for nothing?"
  assert.equal(
    await hmacHex("Jefe", "what do ya want for nothing?"),
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  );
  assert.equal(await sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(await hmacHex("a", "b"), await hmacHex("a", "b"));
  assert.notEqual(await hmacHex("a", "b"), await hmacHex("a", "c"));
  assert.notEqual(await hmacHex("a", "b"), await hmacHex("c", "b"));
});
