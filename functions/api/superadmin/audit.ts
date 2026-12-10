/* GET /api/superadmin/audit - read the activity log.
 *
 * Read-only, on purpose and by construction:
 *   - only GET is implemented; POST/PUT/DELETE answer 405 `method_not_allowed`
 *     with an Allow header, so there is no route through this API that can
 *     create, edit or drop an event;
 *   - events are written by the endpoints that cause them (functions/lib/
 *     audit.ts), never from a request body;
 *   - the log is append-only on disk too: each day is one KV key with a TTL,
 *     and nothing in the codebase calls delete on it.
 *
 * So "audit logs cannot be edited by normal users" holds for every user,
 * including a signed-in one holding a stolen session: the capability does not
 * exist anywhere to be reached.
 *
 * Query parameters:
 *   days    1..30, default 7     how far back to read
 *   limit   1..500, default 100  maximum events returned
 *   type    one of the known event types, to filter
 *
 * Access: requires a live session (requireAuth); anonymous callers get 401.
 */

import { requireAuth, storeErrorResponse, type FnHandler } from "../../lib/admin.ts";
import { json, jsonError, methodNotAllowed } from "../../lib/http.ts";
import { AuditTypeValues, isAuditType, loadAudit, type AuditType } from "../../lib/audit.ts";

function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "GET") return methodNotAllowed("GET");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const typeParam = url.searchParams.get("type");
  let typeFilter: AuditType | undefined;
  if (typeParam !== null) {
    if (!isAuditType(typeParam)) {
      return jsonError(
        400,
        "bad_request",
        `Unknown event type. Use one of: ${Object.keys(AuditTypeValues).join(", ")}.`,
      );
    }
    typeFilter = typeParam;
  }

  try {
    const page = await loadAudit(env, {
      days: intParam(url, "days", 7, 1, 30),
      limit: intParam(url, "limit", 100, 1, 500),
      type: typeFilter,
    });
    return json({
      ...page,
      readOnly: true,
      types: Object.keys(AuditTypeValues),
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    // A missing binding answers through the same helper the auth routes use,
    // so this route reports the store problem identically instead of
    // inventing its own 503 text.
    return storeErrorResponse(error);
  }
};
