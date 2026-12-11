/* Cryptographic primitives for the Super Admin API.
 *
 * WHY THE WORK IS SPLIT IN HALF
 * -----------------------------
 * Cloudflare Workers on the Free plan allow **10 ms of CPU time per HTTP
 * request** (developers.cloudflare.com/workers/platform/limits, read
 * 2026-12-09; Workers Paid allows 5 min). A password KDF slow enough to be
 * worth anything cannot run inside 10 ms: measured on the build machine,
 * PBKDF2-SHA256 manages ~5,800 iterations/ms, so the 600,000 iterations the
 * OWASP 2023 guidance asks for would need ~104 ms and would be killed.
 *
 * So the expensive half runs in the browser, where there is no such limit:
 *
 *     client:  K = PBKDF2-SHA256(password, clientSalt, 600_000)   ~0.3-1 s
 *     client:  sends K
 *     server:  V = PBKDF2-SHA256(K, serverSalt, SERVER_ITERATIONS) ~1 ms
 *     server:  stores V, never K, never the password
 *
 * Two properties fall out of that split and both are load-bearing:
 *
 *   1. The password never leaves the browser, and the value that does travel
 *      (K) is not what is stored, so a leaked store cannot be replayed as a
 *      login.
 *   2. An attacker holding the store still has to guess the password: each
 *      guess costs 600,000 + SERVER_ITERATIONS iterations, which is the whole
 *      point of the KDF. The server's own contribution is deliberately small
 *      - it only has to keep the stored value from equaling the sent one.
 *
 * Everything here is Web Crypto, which exists in both the Workers runtime and
 * browsers, so the same module can be reasoned about on both sides.
 */

const encoder = new TextEncoder();

/** Hex-encode bytes. Lower case, no separators. */
export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/**
 * Decode hex. Throws on anything that is not whole-byte hex.
 *
 * The return type is `Uint8Array<ArrayBuffer>` (not the default
 * `ArrayBufferLike`) because Web Crypto's `BufferSource` does not accept a
 * view over a `SharedArrayBuffer`, and this value goes straight into
 * `deriveBits` as a salt.
 */
export function fromHex(hex: unknown): Uint8Array<ArrayBuffer> {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0) {
    throw new Error("expected non-empty hex string with even length");
  }
  if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error("expected hex string");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** `byteLength` cryptographically random bytes, hex-encoded. */
export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/**
 * PBKDF2-HMAC-SHA-256 -> hex.
 *
 * `iterations` is validated by the caller, not here: this is the primitive,
 * the policy about how many iterations are acceptable lives with the callers
 * (CLIENT_ITERATIONS_MIN in admin.ts, SERVER_ITERATIONS in the same file).
 */
export async function pbkdf2Hex(
  secret: string,
  saltHex: string,
  iterations: number,
  byteLength = 32,
): Promise<string> {
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error("iterations must be a positive integer");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromHex(saltHex), iterations },
    key,
    byteLength * 8,
  );
  return toHex(new Uint8Array(bits));
}

/**
 * Constant-time string comparison.
 *
 * Length is compared first and does leak length, which is acceptable here:
 * every secret this guards is a fixed-width hex digest, so length is public
 * anyway. The contents are compared without an early exit.
 */
export function timingSafeEqualHex(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** HMAC-SHA-256 -> hex. Used for session signing and CSRF token derivation. */
export async function hmacHex(key: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return toHex(new Uint8Array(sig));
}

/** SHA-256 -> hex over a UTF-8 string. */
export async function sha256Hex(message: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(message));
  return toHex(new Uint8Array(digest));
}

/**
 * SHA-256 -> hex over raw bytes.
 *
 * Separate from sha256Hex because patch bytes must be hashed as bytes:
 * re-encoding a binary file as a UTF-8 string would corrupt it (and is what
 * the upload path used to do). `ArrayBuffer`-backed typing keeps the value
 * acceptable to Web Crypto's BufferSource.
 */
export async function sha256BytesHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(new Uint8Array(digest));
}
