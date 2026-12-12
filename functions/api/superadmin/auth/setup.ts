/* POST /api/superadmin/auth/setup - first-time Super Admin creation.
 *
 * Three gates, checked in this order and each of them able to refuse:
 *
 *   1. rate limit   - 5 attempts per hour per address;
 *   2. setup token  - SUPER_ADMIN_SETUP_TOKEN must be set AND match. Without
 *                     this, whoever reaches a fresh deploy first owns the
 *                     panel, so setup stays locked until an operator opens it
 *                     deliberately;
 *   3. no account   - once a record exists this returns 409 forever, so setup
 *                     can never be used to add or replace an account.
 *
 * The body carries `proof` = K = PBKDF2(password, salt, iterations), computed
 * in the browser. This endpoint never sees the password. It wraps K once more
 * with a server-side salt before storing, so the value on disk is not the
 * value that travelled.
 *
 * Known limitation, stated rather than hidden: KV has no compare-and-swap, so
 * two setup requests racing in the same millisecond could both pass gate 3.
 * Both would need the setup token, and the token is only valid during the
 * minutes an operator is setting up, so the window is not reachable by an
 * outsider. A later phase that writes audit records can add a lock key here.
 */

import {
  CLIENT_ITERATIONS_MIN,
  rateLimitResponse,
  serverIterations,
  setupTokenConfigured,
  setupTokenValid,
  storeErrorResponse,
  type FnHandler,
} from "../../../lib/admin.ts";
import { clientIp, json, jsonError, rateLimit, readJsonBody } from "../../../lib/http.ts";
import { pbkdf2Hex, randomHex, timingSafeEqualHex } from "../../../lib/crypto.ts";
import { loadAccount, saveAccount, type SuperAdminRecord } from "../../../lib/store.ts";
import { recordAudit } from "../../../lib/audit.ts";

interface SetupBody {
  setupToken?: unknown;
  salt?: unknown;
  iterations?: unknown;
  proof?: unknown;
}

const HEX_32_BYTES = /^[0-9a-f]{64}$/i;
const HEX_AT_LEAST_16_BYTES = /^[0-9a-f]{32,}$/i;

export const onRequestPost: FnHandler = async ({ request, env }) => {
  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`setup:${ip}`, 5, 60 * 60 * 1000),
    "Too many setup attempts from this address. Try again later.",
  );
  if (blocked) return blocked;

  const body = await readJsonBody<SetupBody>(request);
  if (!body) return jsonError(400, "bad_request", "Expected a small JSON body.");

  if (!setupTokenValid(env, body.setupToken)) {
    // Same status either way, but not the same instruction: a project with no
    // variable needs to be given one, and a project that already has one needs
    // to be told the value did not match. Saying "set it" to someone who set
    // it is false, and this is the first thing an operator sees on a fresh
    // deployment.
    return jsonError(
      403,
      "setup_forbidden",
      setupTokenConfigured(env)
        ? "The setup token was not accepted. Check that you typed the value of " +
          "SUPER_ADMIN_SETUP_TOKEN exactly as it is set on this Pages project " +
          "(Settings > Environment variables), reload this page and submit it again. " +
          "Remove the variable once setup is complete."
        : "First-time setup is locked: this project has no SUPER_ADMIN_SETUP_TOKEN. " +
          "Set it on this Pages project (Settings > Environment variables) to a random " +
          "value of at least 16 characters, reload this page and submit it as the setup " +
          "token. Remove the variable afterwards.",
    );
  }

  // Re-read immediately before writing: the account may have appeared since
  // the page loaded.
  let existing;
  try {
    existing = await loadAccount(env);
  } catch (error) {
    return storeErrorResponse(error);
  }
  if (existing) {
    return jsonError(409, "already_setup", "A Super Admin account already exists. Sign in instead.");
  }

  const salt = typeof body.salt === "string" ? body.salt : "";
  const proof = typeof body.proof === "string" ? body.proof : "";
  const iterations = typeof body.iterations === "number" ? body.iterations : 0;

  if (!HEX_AT_LEAST_16_BYTES.test(salt)) {
    return jsonError(400, "bad_request", "The client salt is missing or malformed.");
  }
  if (!Number.isInteger(iterations) || iterations < CLIENT_ITERATIONS_MIN) {
    return jsonError(
      400,
      "weak_derivation",
      `Client iterations must be an integer of at least ${CLIENT_ITERATIONS_MIN}.`,
    );
  }
  if (!HEX_32_BYTES.test(proof)) {
    return jsonError(400, "bad_request", "The proof is missing or malformed.");
  }

  const serverSalt = randomHex(16);
  const serverIters = serverIterations(env);
  const verifier = await pbkdf2Hex(proof, serverSalt, serverIters);

  const now = Date.now();
  const record: SuperAdminRecord = {
    v: 1,
    id: "superadmin",
    clientSalt: salt,
    clientIterations: iterations,
    serverSalt,
    serverIterations: serverIters,
    verifier,
    gen: 1,
    epoch: 1,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await saveAccount(env, record);
  } catch (error) {
    return storeErrorResponse(error);
  }

  // Verify what was written rather than trusting the write: a store that
  // silently truncates would otherwise hand back a login that cannot work.
  let written;
  try {
    written = await loadAccount(env);
  } catch (error) {
    return storeErrorResponse(error);
  }
  if (!written || !timingSafeEqualHex(written.verifier, verifier)) {
    return jsonError(500, "setup_verify_failed", "The account was written but could not be read back. Retry setup.");
  }

  // The log's first entry. Written after the read-back check, so a setup
  // that failed verification never records itself as having succeeded.
  await recordAudit(env, { type: "setup", actor: "superadmin", ip, detail: "first-time setup completed" });

  return json({ ok: true, setupComplete: true }, 201);
};
