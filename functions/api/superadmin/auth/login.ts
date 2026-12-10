/* POST /api/superadmin/auth/login
 *
 * Body: { proof } where proof = K = PBKDF2(password, clientSalt, clientIterations),
 * derived in the browser from the salt the challenge endpoint handed out.
 *
 * The server re-wraps K with the STORED serverSalt/serverIterations and
 * compares it to the stored verifier in constant time. Client-supplied salt
 * and iteration counts are ignored on purpose: only the stored parameters
 * take part, so no request can negotiate a weaker check.
 *
 * Failure is a single generic 401 for every wrong-password shape - malformed
 * proof, wrong password, no account - so the response never tells a caller
 * which of those they hit.
 *
 * TWO COUNTERS, BOTH CHECKED BEFORE THE PASSWORD IS EVALUATED
 *   address  every attempt, 30 per 10 minutes - a volumetric guard;
 *   account  failures only, 8 per 10 minutes - the guess-rate guard.
 *
 * The account counter is checked before verification rather than after: if
 * guesses were evaluated first, a distributed attacker could guess at full
 * speed and the lockout would be cosmetic. The price is that a wrong-password
 * flood also stops the right password until the window slides - ten minutes,
 * accepted deliberately for a single high-value account (see functions/lib/
 * http.ts, which records the same reasoning).
 *
 * A successful sign-in clears the failure counter, so the admin is never
 * locked out by their own earlier typos.
 */

import {
  rateLimitResponse,
  requireSecret,
  sessionTtlSeconds,
  storeErrorResponse,
  type FnHandler,
} from "../../../lib/admin.ts";
import {
  checkLimit,
  clearAttempts,
  clientIp,
  json,
  jsonError,
  readJsonBody,
  recordAttempt,
} from "../../../lib/http.ts";
import { pbkdf2Hex, timingSafeEqualHex } from "../../../lib/crypto.ts";
import { loadAccount } from "../../../lib/store.ts";
import { csrfTokenFor, sessionCookie, signSession } from "../../../lib/session.ts";
import { recordAudit } from "../../../lib/audit.ts";

interface LoginBody {
  proof?: unknown;
}

const WINDOW_MS = 10 * 60 * 1000;
const ADDRESS_LIMIT = 30;
const FAILURE_LIMIT = 8;

const INVALID = () => jsonError(401, "invalid_credentials", "The password is incorrect.");

export const onRequestPost: FnHandler = async ({ request, env }) => {
  const ip = clientIp(request);
  const ipKey = `login:ip:${ip}`;

  const byAddress = rateLimitResponse(
    checkLimit(ipKey, ADDRESS_LIMIT, WINDOW_MS),
    "Too many sign-in attempts from this address. Wait a few minutes and try again.",
  );
  if (byAddress) {
    // Recorded, not just answered: a flood is exactly what the log exists to
    // show. The write is coalesced in audit.ts so this cannot burn the quota.
    await recordAudit(env, { type: "login_rate_limited", actor: "anonymous", ip, detail: "address attempt limit reached" });
    return byAddress;
  }
  recordAttempt(ipKey);

  const body = await readJsonBody<LoginBody>(request);
  if (!body) {
    await recordAudit(env, { type: "login_failure", actor: "anonymous", ip, detail: "malformed request body" });
    return INVALID();
  }

  let account;
  try {
    account = await loadAccount(env);
  } catch (error) {
    return storeErrorResponse(error);
  }
  if (!account) {
    await recordAudit(env, { type: "login_failure", actor: "anonymous", ip, detail: "no account record exists" });
    return INVALID();
  }

  const failureKey = `login:acct:${account.id}`;
  const byAccount = rateLimitResponse(
    checkLimit(failureKey, FAILURE_LIMIT, WINDOW_MS),
    "Too many failed sign-in attempts. Wait a few minutes and try again.",
  );
  if (byAccount) {
    await recordAudit(env, { type: "login_rate_limited", actor: account.id, ip, detail: "account failure limit reached" });
    return byAccount;
  }

  // Every refusal from here counts as a failure against the account, so the
  // counter cannot be dodged by sending a malformed proof instead. The audit
  // entry carries no password and no proof - only that a sign-in was refused.
  const refuse = async (detail: string): Promise<Response> => {
    recordAttempt(failureKey);
    await recordAudit(env, { type: "login_failure", actor: account.id, ip, detail });
    return INVALID();
  };

  const proof = typeof body.proof === "string" ? body.proof : "";
  if (!/^[0-9a-f]{64}$/i.test(proof)) return refuse("proof missing or malformed");

  const candidate = await pbkdf2Hex(proof, account.serverSalt, account.serverIterations);
  if (!timingSafeEqualHex(candidate, account.verifier)) return refuse("password rejected");

  clearAttempts(failureKey);

  const secret = requireSecret(env);
  if (typeof secret !== "string") return secret;

  const ttl = sessionTtlSeconds(env);
  const { token, payload } = await signSession(
    { sub: "superadmin", role: "superadmin", epoch: account.epoch },
    secret,
    ttl,
  );

  await recordAudit(env, {
    type: "login_success",
    actor: account.id,
    ip,
    detail: `session issued, expires in ${Math.round(ttl / 60)} min`,
  });

  return json(
    { ok: true, expiresAt: payload.exp, csrfToken: await csrfTokenFor(payload, secret) },
    200,
    { "Set-Cookie": sessionCookie(token, ttl) },
  );
};
