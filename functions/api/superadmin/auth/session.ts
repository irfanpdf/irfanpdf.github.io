/* GET /api/superadmin/auth/session - who am I, and the CSRF token for this visit.
 *
 * 401 with { authenticated: false } when there is no live session: the login
 * page uses that as "show the sign-in form", and every other caller uses it
 * as "access denied". The response carries the CSRF token because a
 * cross-origin page cannot read this response, which is exactly what makes
 * the token unguessable to an attacker's script.
 *
 * This is also the only place the panel learns account metadata (created,
 * last change, KDF parameters), so the dashboard needs no extra endpoint.
 */

import { csrfTokenFor } from "../../../lib/session.ts";
import { json, jsonError } from "../../../lib/http.ts";
import { requireAuth, sessionSecretOrNull, type FnHandler } from "../../../lib/admin.ts";

export const onRequestGet: FnHandler = async ({ request, env }) => {
  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const secret = sessionSecretOrNull(env);
  if (!secret) return jsonError(503, "server_misconfigured", "The session secret is not configured.");

  const { session, account } = auth;
  return json({
    authenticated: true,
    role: session.role,
    issuedAt: session.iat,
    expiresAt: session.exp,
    sessionId: session.jti.slice(0, 8),
    csrfToken: await csrfTokenFor(session, secret),
    account: {
      // clientSalt is not a secret - the challenge endpoint hands it to
      // anonymous callers, because the browser needs it to derive K. It is
      // echoed here so the change-password form can re-derive the CURRENT
      // proof against the same parameters the login form used.
      clientSalt: account.clientSalt,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      passwordGeneration: account.gen,
      clientIterations: account.clientIterations,
      serverIterations: account.serverIterations,
    },
  });
};
