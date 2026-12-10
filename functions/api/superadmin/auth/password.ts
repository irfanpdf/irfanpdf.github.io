/* POST /api/superadmin/auth/password - change the Super Admin password.
 *
 * Body:
 *   { currentProof, salt, iterations, proof }
 *     currentProof = K(current password)   verified against the stored record
 *     salt/iterations                     parameters for the NEW password
 *     proof          = K(new password)     wrapped and stored
 *
 * Effects, in order:
 *   1. session + CSRF required - you must already be signed in;
 *   2. the current password is verified in constant time;
 *   3. a fresh server salt is generated and the new proof wrapped with it, so
 *      the stored verifier never equals anything that was on the wire;
 *   4. the session epoch is bumped, which invalidates EVERY existing session
 *      - that is how a stolen cookie is retired without a session list;
 *   5. this device is issued a fresh session so the admin is not logged out of
 *      the tab they are using.
 *
 * KV has no transactions, so step 3-4 are one `put`. If the put fails nothing
 * is changed, and the old password still works.
 */

import {
  CLIENT_ITERATIONS_MIN,
  rateLimitResponse,
  requireAuth,
  requireCsrf,
  requireSecret,
  serverIterations,
  sessionTtlSeconds,
  storeErrorResponse,
  type FnHandler,
} from "../../../lib/admin.ts";
import { clientIp, json, jsonError, rateLimit, readJsonBody } from "../../../lib/http.ts";
import { pbkdf2Hex, randomHex, timingSafeEqualHex } from "../../../lib/crypto.ts";
import { saveAccount, type SuperAdminRecord } from "../../../lib/store.ts";
import { csrfTokenFor, sessionCookie, signSession } from "../../../lib/session.ts";
import { recordAudit } from "../../../lib/audit.ts";

interface PasswordBody {
  currentProof?: unknown;
  salt?: unknown;
  iterations?: unknown;
  proof?: unknown;
}

const HEX_32_BYTES = /^[0-9a-f]{64}$/i;
const HEX_AT_LEAST_16_BYTES = /^[0-9a-f]{32,}$/i;

export const onRequestPost: FnHandler = async ({ request, env }) => {
  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const refused = await requireCsrf(request, auth.session, env);
  if (refused) return refused;

  const blocked = rateLimitResponse(
    rateLimit(`password:${clientIp(request)}`, 5, 15 * 60 * 1000),
    "Too many password-change attempts. Wait a few minutes and try again.",
  );
  if (blocked) return blocked;

  const body = await readJsonBody<PasswordBody>(request);
  if (!body) return jsonError(400, "bad_request", "Expected a small JSON body.");

  const currentProof = typeof body.currentProof === "string" ? body.currentProof : "";
  const salt = typeof body.salt === "string" ? body.salt : "";
  const proof = typeof body.proof === "string" ? body.proof : "";
  const iterations = typeof body.iterations === "number" ? body.iterations : 0;

  if (!HEX_32_BYTES.test(currentProof)) {
    return jsonError(401, "invalid_credentials", "The current password is incorrect.");
  }
  if (!HEX_AT_LEAST_16_BYTES.test(salt) || !HEX_32_BYTES.test(proof)) {
    return jsonError(400, "bad_request", "The new password parameters are missing or malformed.");
  }
  if (!Number.isInteger(iterations) || iterations < CLIENT_ITERATIONS_MIN) {
    return jsonError(400, "weak_derivation", `Client iterations must be at least ${CLIENT_ITERATIONS_MIN}.`);
  }

  const account = auth.account;
  const candidate = await pbkdf2Hex(currentProof, account.serverSalt, account.serverIterations);
  if (!timingSafeEqualHex(candidate, account.verifier)) {
    return jsonError(401, "invalid_credentials", "The current password is incorrect.");
  }

  const serverSalt = randomHex(16);
  const serverIters = serverIterations(env);
  const verifier = await pbkdf2Hex(proof, serverSalt, serverIters);

  const updated: SuperAdminRecord = {
    ...account,
    clientSalt: salt,
    clientIterations: iterations,
    serverSalt,
    serverIterations: serverIters,
    verifier,
    gen: account.gen + 1,
    // Bumping the epoch retires every session issued before this moment,
    // including this tab's own - which is why a fresh one is issued below.
    epoch: account.epoch + 1,
    updatedAt: Date.now(),
  };

  try {
    await saveAccount(env, updated);
  } catch (error) {
    return storeErrorResponse(error);
  }

  // Recorded only after the write succeeded - and never with anything
  // password-shaped: the entry says which generation it was and that every
  // earlier session was retired with it.
  await recordAudit(env, {
    type: "password_change",
    actor: auth.session.sub,
    ip: clientIp(request),
    detail: `password generation ${updated.gen}; all earlier sessions revoked`,
  });

  const secret = requireSecret(env);
  if (typeof secret !== "string") return secret;

  const ttl = sessionTtlSeconds(env);
  const { token, payload } = await signSession(
    { sub: "superadmin", role: "superadmin", epoch: updated.epoch },
    secret,
    ttl,
  );

  return json(
    {
      ok: true,
      passwordChanged: true,
      passwordGeneration: updated.gen,
      expiresAt: payload.exp,
      csrfToken: await csrfTokenFor(payload, secret),
    },
    200,
    { "Set-Cookie": sessionCookie(token, ttl) },
  );
};
