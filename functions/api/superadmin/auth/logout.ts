/* POST /api/superadmin/auth/logout
 *
 * A session is a signed cookie with no server-side record, so there is no
 * list to remove the token from. Clearing the cookie logs THIS browser out,
 * and it would be misleading to call that "signed out" on its own: anyone
 * holding a copy of the token would keep working until it expired.
 *
 * So sign-out also bumps the account's session epoch. Every token issued
 * before that bump stops verifying (requireAuth compares the two), which is
 * what makes signing out revoke the session everywhere rather than just
 * forgetting it here. The same mechanism is what a password change uses.
 *
 * Order matters: the epoch is written first, and only then is the cookie
 * cleared. If the write fails the endpoint reports the failure and leaves the
 * cookie alone, so the response never claims a revocation that did not
 * happen. Clearing a cookie that is not there is still a success, so a
 * double-click or a stale tab never shows an error.
 *
 * The CSRF header is required when a session is present, which stops a
 * third-party page from logging the admin out by firing a request at this URL.
 */

import { clearSessionCookie, sessionFromRequest } from "../../../lib/session.ts";
import {
  requireCsrf,
  sessionSecretOrNull,
  storeErrorResponse,
  type FnHandler,
} from "../../../lib/admin.ts";
import { clientIp, json } from "../../../lib/http.ts";
import { loadAccount, saveAccount } from "../../../lib/store.ts";
import { recordAudit } from "../../../lib/audit.ts";

export const onRequestPost: FnHandler = async ({ request, env }) => {
  const secret = sessionSecretOrNull(env);
  const session = secret ? await sessionFromRequest(request, secret) : null;

  if (session) {
    const refused = await requireCsrf(request, session, env);
    if (refused) return refused;

    let account;
    try {
      account = await loadAccount(env);
    } catch (error) {
      return storeErrorResponse(error);
    }

    // Only bump when this session still belongs to the current epoch; a
    // repeat sign-out must not keep advancing it for no reason.
    if (account && account.epoch === session.epoch) {
      try {
        await saveAccount(env, { ...account, epoch: account.epoch + 1 });
      } catch (error) {
        return storeErrorResponse(error);
      }
    }

    // Recorded after the revocation, never before: the log must not claim a
    // sign-out that the write above refused to perform.
    await recordAudit(env, {
      type: "logout",
      actor: session.sub,
      ip: clientIp(request),
      detail: "session revoked by sign-out",
    });
  }

  return json({ ok: true, signedOut: true }, 200, { "Set-Cookie": clearSessionCookie() });
};
