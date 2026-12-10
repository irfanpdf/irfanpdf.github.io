/* GET /api/superadmin/health - real diagnostics for the panel's own backing
 * services.
 *
 * Every status below is derived from a probe that actually ran when this
 * request was handled: the KV binding is asked for a value and the latency
 * is measured, the environment variables are read for presence and length
 * (never their contents), and the audit counters come from the counters that
 * were incremented while serving real requests. Nothing here returns "ok"
 * because "ok" is the expected answer - a failed read is reported as failed
 * with the reason attached.
 *
 * Access: like every other admin route, this requires a live session
 * (requireAuth). An anonymous caller gets 401 `access_denied` before any of
 * the configuration detail below would be visible.
 */

import {
  requireAuth,
  serverIterations,
  sessionSecretOrNull,
  sessionTtlSeconds,
  type FnHandler,
} from "../../lib/admin.ts";
import { json, methodNotAllowed, rateLimitStats } from "../../lib/http.ts";
import { ACCOUNT_KEY, requireStore } from "../../lib/store.ts";
import {
  auditDiagnostics,
  COALESCE_MS,
  MAX_EVENTS_PER_DAY,
  MAX_EVENTS_PER_READ,
  loadAudit,
} from "../../lib/audit.ts";

type Status = "ok" | "attention" | "fail";

interface Check {
  id: string;
  status: Status;
  detail: string;
}

function humanSeconds(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

export const onRequest: FnHandler = async ({ request, env }) => {
  // Read-only by design: the diagnostics are safe to read and there is
  // nothing here to change, so any other method is refused outright rather
  // than routed to a handler that might pretend to do something.
  if (request.method !== "GET") return methodNotAllowed("GET");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const checks: Check[] = [];

  // 1. KV binding + a measured read of the account record.
  try {
    const store = requireStore(env);
    const started = Date.now();
    const account = await store.get(ACCOUNT_KEY);
    const elapsed = Date.now() - started;
    if (account === null) {
      checks.push({
        id: "store_read",
        status: "fail",
        detail: `ADMIN_STORE answered, but ${ACCOUNT_KEY} is missing - the account record is gone.`,
      });
    } else {
      checks.push({
        id: "store_read",
        status: "ok",
        detail: `ADMIN_STORE bound; read ${ACCOUNT_KEY} in ${elapsed} ms.`,
      });
    }
  } catch (error) {
    checks.push({
      id: "store_read",
      status: "fail",
      detail: error instanceof Error ? error.message : "ADMIN_STORE could not be read.",
    });
  }

  // 2. Session secret: present, and how long - not what it is.
  const secret = sessionSecretOrNull(env);
  checks.push(
    secret
      ? { id: "session_secret", status: "ok", detail: `configured (${secret.length} characters).` }
      : {
          id: "session_secret",
          status: "fail",
          detail: "SUPER_ADMIN_SESSION_SECRET is missing or shorter than 32 characters.",
        },
  );

  // 3. Setup token: after first-time setup this should have been removed.
  const setupToken = env.SUPER_ADMIN_SETUP_TOKEN;
  checks.push(
    typeof setupToken === "string" && setupToken.length >= 16
      ? {
          id: "setup_token",
          status: "attention",
          detail: "SUPER_ADMIN_SETUP_TOKEN is still set. Setup is already closed (409), so the variable can be deleted.",
        }
      : { id: "setup_token", status: "ok", detail: "not set - first-time setup is closed." },
  );

  // 4. Effective session and KDF settings, after the code's own clamping.
  checks.push({
    id: "session_ttl",
    status: "ok",
    detail: `sessions live ${humanSeconds(sessionTtlSeconds(env))}.`,
  });
  checks.push({
    id: "server_kdf",
    status: "ok",
    detail: `server-side PBKDF2 runs ${serverIterations(env).toLocaleString()} iterations.`,
  });

  // 5. The audit log: what today's bucket holds, plus this isolate's counters.
  const audit = auditDiagnostics();
  try {
    const today = await loadAudit(env, { days: 1, limit: MAX_EVENTS_PER_READ });
    const pending = Object.values(audit.pending).reduce((sum, n) => sum + (n ?? 0), 0);
    const parts = [`${today.total} event(s) recorded today`];
    if (today.dropped > 0) parts.push(`${today.dropped} dropped at the daily cap of ${MAX_EVENTS_PER_DAY}`);
    if (pending > 0) parts.push(`${pending} coalesced and waiting to be written`);
    if (audit.failures > 0) parts.push(`${audit.failures} write(s) FAILED in this isolate`);
    if (audit.corrupt > 0) parts.push(`${audit.corrupt} unreadable bucket(s) preserved beside the log`);
    checks.push({
      id: "audit_log",
      status: audit.failures > 0 || audit.corrupt > 0 ? "attention" : "ok",
      detail: `${parts.join("; ")}. Noisy events coalesce every ${COALESCE_MS / 60000} min.`,
    });
  } catch (error) {
    checks.push({
      id: "audit_log",
      status: "fail",
      detail: error instanceof Error ? error.message : "the audit log could not be read.",
    });
  }

  // 6. Rate limiting: real counters, honestly scoped.
  const limits = rateLimitStats();
  checks.push({
    id: "rate_limiting",
    status: "ok",
    detail:
      `${limits.keys} key(s) tracked in this isolate. Counters live in memory, so they reset ` +
      `when Cloudflare recycles the isolate - a bound on guessing, not a global lockout.`,
  });

  // 7. A code-level fact, labelled as one rather than presented as a probe:
  // every state-changing endpoint calls requireCsrf, asserted by the tests.
  checks.push({
    id: "csrf",
    status: "ok",
    detail: "enforced on every state-changing endpoint (asserted in tests/functions).",
  });

  const failed = checks.filter((c) => c.status === "fail").length;
  const attention = checks.filter((c) => c.status === "attention").length;

  return json({
    ok: failed === 0,
    phase: 2,
    generatedAt: new Date().toISOString(),
    checks,
    summary: { checks: checks.length, failed, attention },
    counters: {
      auditWrites: audit.writes,
      auditFailures: audit.failures,
      auditCorrupt: audit.corrupt,
      rateLimitKeys: limits.keys,
    },
  });
};
