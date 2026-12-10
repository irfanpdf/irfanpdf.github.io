/* GET /api/superadmin/overview - the figures the dashboard opens with.
 *
 * Everything here is read from the account record the session already
 * required, or from the audit log: when the account was created and last
 * changed, which password generation and session epoch are in force, how
 * much activity the log holds, and when the last sign-in actually happened.
 * There is no placeholder value - a figure the API cannot produce is simply
 * absent from the response and the panel says so.
 *
 * Access: requires a live session (requireAuth); anonymous callers get 401.
 */

import { requireAuth, sessionTtlSeconds, type FnHandler } from "../../lib/admin.ts";
import { json, methodNotAllowed } from "../../lib/http.ts";
import { loadAudit, type AuditEvent } from "../../lib/audit.ts";

function lastOfType(events: AuditEvent[], type: AuditEvent["type"]): AuditEvent | null {
  for (const event of events) if (event.type === type) return event;
  return null;
}

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "GET") return methodNotAllowed("GET");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const { session, account } = auth;

  // The activity summary reads the last seven days. Reads are an order of
  // magnitude cheaper than writes on the free tier, so this stays a plain
  // read rather than a second index that would need writing on every event.
  let activity: {
    today: number;
    last7Days: number;
    dropped: number;
    lastEvent: AuditEvent | null;
    lastSignIn: AuditEvent | null;
    lastFailure: AuditEvent | null;
  } | null = null;
  try {
    // Two reads: the seven-day page for history and totals, and today's
    // bucket for an exact today count that the 500-event cap cannot skew.
    const week = await loadAudit(env, { days: 7, limit: 500 });
    const todayPage = await loadAudit(env, { days: 1, limit: 1 });
    activity = {
      today: todayPage.total,
      last7Days: week.total,
      dropped: week.dropped,
      lastEvent: week.events[0] ?? null,
      lastSignIn: lastOfType(week.events, "login_success"),
      lastFailure: lastOfType(week.events, "login_failure"),
    };
  } catch {
    // The account record itself already proved the store works, so reaching
    // this catch means the audit buckets specifically could not be read.
    // Report it as unknown rather than as zero activity.
    activity = null;
  }

  return json({
    account: {
      id: account.id,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      passwordGeneration: account.gen,
      sessionEpoch: account.epoch,
      clientIterations: account.clientIterations,
      serverIterations: account.serverIterations,
    },
    session: {
      role: session.role,
      issuedAt: session.iat,
      expiresAt: session.exp,
      sessionId: session.jti,
      ttlSeconds: sessionTtlSeconds(env),
    },
    activity,
    generatedAt: new Date().toISOString(),
  });
};
