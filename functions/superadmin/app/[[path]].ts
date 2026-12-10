/* /superadmin/app/* - the gate in front of the dashboard's own HTML.
 *
 * Cloudflare Pages routes a request to a Function whenever one matches, and
 * falls back to the static asset only when none does (documented in
 * "Routing", read 2026-12-09). So this catch-all sits in front of the
 * exported page at out/superadmin/app/ and answers 401 `access_denied` to
 * anyone without a live session - the page itself is never handed out
 * unauthenticated, which is what "protect all Super Admin routes using
 * backend authentication" has to mean on a static host.
 *
 * With a valid session the request is passed to the asset binding, which
 * serves the exported file. Nothing under /superadmin/app/ is a secret: the
 * page contains no data of its own - every figure it shows comes from the API
 * behind the same session check.
 */

import { clientIp, jsonError } from "../../lib/http.ts";
import { requireAuth, type FnHandler } from "../../lib/admin.ts";
import { recordAudit } from "../../lib/audit.ts";

export const onRequest: FnHandler = async ({ request, env }) => {
  const auth = await requireAuth(request, env);
  if (!auth.ok) {
    // A direct probe of the dashboard route is the most interesting refusal
    // to log. The write is coalesced (audit.ts), so a scanner cannot use it
    // to exhaust KV's write quota, and it never delays the refusal itself
    // into anything the caller could mistake for a different answer.
    await recordAudit(env, {
      type: "access_denied",
      actor: "anonymous",
      ip: clientIp(request),
      detail: `${request.method} ${new URL(request.url).pathname} refused`,
    });
    return auth.response;
  }

  if (!env.ASSETS) {
    return jsonError(
      500,
      "assets_unavailable",
      "This project has no static asset binding, so the dashboard cannot be served.",
    );
  }
  return env.ASSETS.fetch(request);
};
