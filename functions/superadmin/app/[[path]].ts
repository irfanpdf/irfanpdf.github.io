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

import { jsonError } from "../../lib/http.ts";
import { requireAuth, type FnHandler } from "../../lib/admin.ts";

export const onRequest: FnHandler = async ({ request, env }) => {
  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  if (!env.ASSETS) {
    return jsonError(
      500,
      "assets_unavailable",
      "This project has no static asset binding, so the dashboard cannot be served.",
    );
  }
  return env.ASSETS.fetch(request);
};
