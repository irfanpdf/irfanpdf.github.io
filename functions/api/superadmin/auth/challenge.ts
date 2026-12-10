/* GET /api/superadmin/auth/challenge
 *
 * Everything the browser needs to derive a proof, and nothing else:
 *   - before setup:  { setupRequired: true }
 *   - after setup:   { clientSalt, clientIterations }
 *
 * The salt and iteration count come from the stored record, never from the
 * caller, so a client cannot talk the server into a weaker derivation later
 * on. This is the only unauthenticated read that reveals whether setup has
 * happened, which the login page needs in order to show the right form; it
 * exposes no secret.
 */

import { rateLimitResponse, storeErrorResponse, type FnHandler } from "../../../lib/admin.ts";
import { clientIp, json, rateLimit } from "../../../lib/http.ts";
import { loadAccount } from "../../../lib/store.ts";

export const onRequestGet: FnHandler = async ({ request, env }) => {
  const blocked = rateLimitResponse(
    rateLimit(`challenge:${clientIp(request)}`, 30, 60_000),
    "Too many requests. Wait a moment and reload the page.",
  );
  if (blocked) return blocked;

  let account;
  try {
    account = await loadAccount(env);
  } catch (error) {
    return storeErrorResponse(error);
  }

  const serverTime = Math.floor(Date.now() / 1000);
  if (!account) return json({ ok: true, setupRequired: true, serverTime });

  return json({
    ok: true,
    setupRequired: false,
    clientSalt: account.clientSalt,
    clientIterations: account.clientIterations,
    serverTime,
  });
};
