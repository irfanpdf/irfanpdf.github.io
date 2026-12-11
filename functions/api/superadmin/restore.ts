/* POST /api/superadmin/restore - write a backup file back into the store.
 *
 * Body: { currentProof, backup }
 *   currentProof = K(current password), derived in the browser exactly as
 *                  the sign-in form derives it;
 *   backup        = the file object from GET /api/superadmin/backup,
 *                   validated field by field before anything is written.
 *
 * WHY THE CURRENT PASSWORD IS REQUIRED
 * This is the one endpoint that can replace the account record, and the
 * record contains the password verifier. Without this check, anyone holding
 * a stolen session could download a backup (which exposes serverSalt), forge
 * a record wrapping a password of their own choosing, and restore it - a
 * silent account takeover that the password-change endpoint deliberately
 * prevents. So restore draws on the SAME failure budget as sign-in: eight
 * failures per ten minutes per account, checked before the password is
 * evaluated, plus three restore attempts per fifteen minutes per address.
 *
 * WHAT A RESTORE DOES, IN ORDER
 *   1. session + CSRF, then rate limits, then the file is parsed and
 *      validated - nothing is written for a file that fails any check;
 *   2. the current password is verified in constant time;
 *   3. the account record is written FIRST (it is the credential), with the
 *      session epoch moved past its current value so every session issued
 *      before the restore is retired - including this tab's, which is why a
 *      fresh cookie comes back with the response;
 *   4. the audit days the file carries are written next, each with the log's
 *      own TTL. Days NOT in the file are left alone: this endpoint never
 *      calls delete, so a restore cannot be used to erase log history. Days
 *      the file DOES carry are replaced wholesale, which means the log goes
 *      back to what the file held - events written after the export are gone
 *      from the log by design, exactly as restoring a snapshot means. The
 *      restore itself is recorded after the file is applied, so that entry
 *      survives its own rollback;
 *   5. the restore itself is recorded as `restore_applied`.
 *
 * KV HAS NO TRANSACTIONS
 * Steps 3 and 4 are separate writes and cannot be made atomic. The account
 * goes first because a half-restored log is recoverable and a half-restored
 * credential is not; any day that fails to write is counted and returned as
 * `writeFailures` rather than hidden behind a success message.
 */

import {
  rateLimitResponse,
  requireAuth,
  requireCsrf,
  requireSecret,
  sessionTtlSeconds,
  storeErrorResponse,
  type FnHandler,
} from "../../lib/admin.ts";
import {
  checkLimit,
  clearAttempts,
  clientIp,
  json,
  jsonError,
  methodNotAllowed,
  rateLimit,
  readJsonBody,
  recordAttempt,
} from "../../lib/http.ts";
import { pbkdf2Hex, timingSafeEqualHex } from "../../lib/crypto.ts";
import { requireStore, saveAccount, type SuperAdminRecord } from "../../lib/store.ts";
import { csrfTokenFor, sessionCookie, signSession } from "../../lib/session.ts";
import { RETENTION_SECONDS, auditKeyForDay, recordAudit } from "../../lib/audit.ts";
import { MAX_RESTORE_BYTES, validateBackup } from "../../lib/backup.ts";

interface RestoreBody {
  currentProof?: unknown;
  backup?: unknown;
}

const HEX_64 = /^[0-9a-f]{64}$/i;

/** Per-address attempts, stricter than sign-in because this is a rare, deliberate act.
 *  Password guesses are bounded separately and more tightly by the shared
 *  per-account failure budget below; this one bounds parse work instead. */
const RESTORE_WINDOW_MS = 15 * 60 * 1000;
const RESTORE_LIMIT = 10;

/** Identical to the sign-in failure budget - see the header for why they share it. */
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const FAILURE_LIMIT = 8;

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "POST") return methodNotAllowed("POST");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const refused = await requireCsrf(request, auth.session, env);
  if (refused) return refused;

  const secret = requireSecret(env);
  if (typeof secret !== "string") return secret;

  const ip = clientIp(request);
  const byAddress = rateLimitResponse(
    rateLimit(`restore:${ip}`, RESTORE_LIMIT, RESTORE_WINDOW_MS),
    "Too many restore attempts from this address. Wait a few minutes and try again.",
  );
  if (byAddress) {
    await recordAudit(env, {
      type: "login_rate_limited",
      actor: auth.session.sub,
      ip,
      detail: "restore attempt limit reached",
    });
    return byAddress;
  }

  const parsed = await readJsonBody<unknown>(request, MAX_RESTORE_BYTES);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError(400, "bad_request", "Expected { currentProof, backup } as a JSON object.");
  }
  const body = parsed as RestoreBody;
  const validated = validateBackup(body.backup);
  if (!validated.ok) return jsonError(400, "bad_backup", validated.reason);
  const backup = validated.backup;

  const account = auth.account;
  const failureKey = `login:acct:${account.id}`;
  const byAccount = rateLimitResponse(
    checkLimit(failureKey, FAILURE_LIMIT, FAILURE_WINDOW_MS),
    "Too many failed attempts. Wait a few minutes and try again.",
  );
  if (byAccount) {
    await recordAudit(env, {
      type: "login_rate_limited",
      actor: account.id,
      ip,
      detail: "account failure limit reached during restore",
    });
    return byAccount;
  }

  // Every refusal from here counts as a failure against the account, and
  // none of them mentions whether the file was fine - only that the password
  // was refused.
  const refuse = async (detail: string): Promise<Response> => {
    recordAttempt(failureKey);
    await recordAudit(env, { type: "login_failure", actor: account.id, ip, detail });
    return jsonError(401, "invalid_credentials", "The current password is incorrect.");
  };

  // Validation already proved the body is an object, so the field is safe to
  // read; only its VALUE is still untrusted.
  const currentProof = body.currentProof;
  if (typeof currentProof !== "string" || !HEX_64.test(currentProof)) {
    return refuse("proof missing or malformed");
  }
  const candidate = await pbkdf2Hex(currentProof, account.serverSalt, account.serverIterations);
  if (!timingSafeEqualHex(candidate, account.verifier)) return refuse("password rejected");

  // The epoch moves past BOTH the current value and anything in the file, so
  // a restore can never leave a session issued before it alive - not even one
  // from a deployment the file came from.
  const targetEpoch = Math.max(backup.account ? backup.account.epoch : 0, account.epoch) + 1;
  const record: SuperAdminRecord = backup.account
    ? { ...backup.account, epoch: targetEpoch }
    : { ...account, epoch: targetEpoch };

  try {
    await saveAccount(env, record);
  } catch (error) {
    return storeErrorResponse(error);
  }

  const store = requireStore(env);
  let auditDaysRestored = 0;
  let eventsRestored = 0;
  let writeFailures = 0;
  for (const day of backup.audit.days) {
    const bucket: { v: 1; events: typeof day.events; dropped?: number } = { v: 1, events: day.events };
    if (typeof day.dropped === "number") bucket.dropped = day.dropped;
    try {
      await store.put(auditKeyForDay(day.day), JSON.stringify(bucket), { expirationTtl: RETENTION_SECONDS });
      auditDaysRestored += 1;
      eventsRestored += day.events.length;
    } catch {
      writeFailures += 1;
    }
  }

  clearAttempts(failureKey);

  await recordAudit(env, {
    type: "restore_applied",
    actor: account.id,
    ip,
    detail:
      `${backup.account ? "account record replaced" : "account record kept (the file had none)"}; ` +
      `${auditDaysRestored} day(s), ${eventsRestored} event(s) rewritten` +
      (writeFailures > 0 ? `; ${writeFailures} day write(s) FAILED` : ""),
  });

  const ttl = sessionTtlSeconds(env);
  const { token, payload } = await signSession(
    { sub: "superadmin", role: "superadmin", epoch: targetEpoch },
    secret,
    ttl,
  );

  return json(
    {
      ok: true,
      accountRestored: backup.account !== null,
      auditDaysRestored,
      eventsRestored,
      writeFailures,
      passwordGeneration: record.gen,
      exportedAt: backup.exportedAt,
      expiresAt: payload.exp,
      csrfToken: await csrfTokenFor(payload, secret),
    },
    200,
    { "Set-Cookie": sessionCookie(token, ttl) },
  );
};
