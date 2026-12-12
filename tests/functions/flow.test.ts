/* End-to-end exercise of the real endpoints, in the order a browser uses them.
 *
 * Every handler below is the exported Pages Function, called with a real
 * Request and a real Response - not a copy of the logic. The only stand-in is
 * the KV namespace, which the code sees as get/put/delete over strings.
 *
 * The client half of the protocol (600,000 browser iterations) is performed
 * here too, so the tests prove the two halves agree rather than trusting a
 * hand-written fixture.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { onRequestGet as challengeGet } from "../../functions/api/superadmin/auth/challenge.ts";
import { onRequestPost as setupPost } from "../../functions/api/superadmin/auth/setup.ts";
import { onRequestPost as loginPost } from "../../functions/api/superadmin/auth/login.ts";
import { onRequestGet as sessionGet } from "../../functions/api/superadmin/auth/session.ts";
import { onRequestPost as logoutPost } from "../../functions/api/superadmin/auth/logout.ts";
import { onRequestPost as passwordPost } from "../../functions/api/superadmin/auth/password.ts";
import { onRequest as backupEndpoint } from "../../functions/api/superadmin/backup.ts";
import { onRequest as restoreEndpoint } from "../../functions/api/superadmin/restore.ts";
import { onRequest as appGuard } from "../../functions/superadmin/app/[[path]].ts";
import { pbkdf2Hex, randomHex } from "../../functions/lib/crypto.ts";
import { SESSION_COOKIE, signSession } from "../../functions/lib/session.ts";
import { CLIENT_ITERATIONS_MIN } from "../../functions/lib/admin.ts";
import { checkLimit, clearAttempts, recordAttempt } from "../../functions/lib/http.ts";

import {
  TEST_IP,
  TEST_SETUP_TOKEN,
  TEST_SECRET,
  body,
  cookieFrom,
  get,
  makeEnv,
  post,
  resetIsolateState,
} from "./helpers.ts";

beforeEach(resetIsolateState);

const PASSWORD = "a-perfectly-ordinary-password";
const OTHER_PASSWORD = "a-completely-different-password";

/** The browser's side of the protocol: derive K the way the login page does. */
async function clientProof(password: string, salt: string): Promise<string> {
  return pbkdf2Hex(password, salt, CLIENT_ITERATIONS_MIN);
}

async function runSetup(env: ReturnType<typeof makeEnv>, password = PASSWORD, token = TEST_SETUP_TOKEN) {
  const salt = randomHex(16);
  const proof = await clientProof(password, salt);
  const res = await setupPost({
    request: post("/api/superadmin/auth/setup", {
      setupToken: token,
      salt,
      iterations: CLIENT_ITERATIONS_MIN,
      proof,
    }),
    env,
    params: {},
  });
  return { res, salt, proof };
}

async function runLogin(env: ReturnType<typeof makeEnv>, password: string, salt: string, ip = TEST_IP) {
  const proof = await clientProof(password, salt);
  return loginPost({
    request: post("/api/superadmin/auth/login", { proof }, {}, ip),
    env,
    params: {},
  });
}

test("the whole sign-in lifecycle, end to end", async () => {
  const env = makeEnv();

  // 1. Before setup the challenge says so, and reveals no parameters.
  const before = await challengeGet({ request: get("/api/superadmin/auth/challenge"), env, params: {} });
  assert.equal(before.status, 200);
  const beforeBody = await body(before);
  assert.equal(beforeBody.setupRequired, true);
  assert.equal(beforeBody.clientSalt, undefined);

  // 2. Setup refuses without the token, and refuses the wrong one. Both are
  //    403, but the instruction must match the cause: this project HAS the
  //    variable, so being told to "set it" would send the operator in circles.
  const noToken = await runSetup(env, PASSWORD, "");
  assert.equal(noToken.res.status, 403);
  const noTokenBody = await body(noToken.res);
  assert.equal(noTokenBody.error, "setup_forbidden");
  assert.match(
    String(noTokenBody.message),
    /not accepted/,
    "an empty token with the variable set must be reported as not accepted",
  );

  const wrongToken = await runSetup(env, PASSWORD, "not-the-right-token-value");
  assert.equal(wrongToken.res.status, 403);
  const wrongTokenBody = await body(wrongToken.res);
  assert.match(
    String(wrongTokenBody.message),
    /not accepted/,
    "a mistyped token must be reported as not accepted",
  );
  assert.doesNotMatch(
    String(wrongTokenBody.message),
    /has no SUPER_ADMIN_SETUP_TOKEN/,
    "must not claim the variable is missing when it is set",
  );

  // 3. Setup succeeds with the right token.
  const setup = await runSetup(env);
  const setupBody = await body(setup.res);
  assert.equal(setup.res.status, 201, JSON.stringify(setupBody));
  assert.equal(setupBody.setupComplete, true);

  // 4. Setup can never run twice.
  const again = await runSetup(env, OTHER_PASSWORD);
  assert.equal(again.res.status, 409);
  assert.equal((await body(again.res)).error, "already_setup");

  // 5. The challenge now hands out the stored derivation parameters.
  const after = await challengeGet({ request: get("/api/superadmin/auth/challenge"), env, params: {} });
  const afterBody = await body(after);
  assert.equal(afterBody.setupRequired, false);
  assert.equal(afterBody.clientSalt, setup.salt, "the salt the client chose is what it gets back");
  assert.equal(afterBody.clientIterations, CLIENT_ITERATIONS_MIN);

  // 6. A wrong password is refused with a generic 401 and no cookie.
  const badLogin = await runLogin(env, OTHER_PASSWORD, setup.salt);
  assert.equal(badLogin.status, 401);
  const badLoginBody = await body(badLogin);
  assert.equal(badLoginBody.error, "invalid_credentials");
  assert.equal(badLogin.headers.get("set-cookie"), null, "no session on failure");

  // 7. A malformed proof is refused with the same message - no oracle.
  const malformed = await loginPost({
    request: post("/api/superadmin/auth/login", { proof: "not-hex-at-all" }),
    env,
    params: {},
  });
  assert.equal(malformed.status, 401);
  assert.equal((await body(malformed)).error, badLoginBody.error);

  // 8. The right password signs in.
  const goodLogin = await runLogin(env, PASSWORD, setup.salt);
  const goodLoginBody = await body(goodLogin);
  assert.equal(goodLogin.status, 200, JSON.stringify(goodLoginBody));
  const cookie = cookieFrom(goodLogin);
  assert.ok(cookie.startsWith("__Host-ipdf_sa="), "session cookie is __Host- prefixed");
  assert.equal(String(goodLoginBody.csrfToken).length, 64);

  // 9. The cookie is accepted, and yields the CSRF token.
  const sess = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: cookie }), env, params: {} });
  assert.equal(sess.status, 200);
  const sessBody = await body(sess);
  assert.equal(sessBody.authenticated, true);
  assert.equal(sessBody.role, "superadmin");
  const sessAccount = sessBody.account as Record<string, unknown>;
  assert.equal(sessAccount.passwordGeneration, 1);
  assert.equal(sessAccount.clientSalt, setup.salt, "the panel needs the client salt to re-derive proofs");
  const csrf = String(sessBody.csrfToken);

  // 10. Without the cookie: access denied.
  const anon = await sessionGet({ request: get("/api/superadmin/auth/session"), env, params: {} });
  assert.equal(anon.status, 401);
  assert.equal((await body(anon)).error, "access_denied");

  // 11. A forged cookie is denied the same way.
  const forged = await sessionGet({
    request: get("/api/superadmin/auth/session", { Cookie: "__Host-ipdf_sa=made.up.token" }),
    env,
    params: {},
  });
  assert.equal(forged.status, 401);

  // 12. A write without the CSRF header is refused even with a good session.
  const noCsrf = await passwordPost({
    request: post(
      "/api/superadmin/auth/password",
      { currentProof: await clientProof(PASSWORD, setup.salt), salt: randomHex(16), iterations: CLIENT_ITERATIONS_MIN, proof: await clientProof(OTHER_PASSWORD, randomHex(16)) },
      { Cookie: cookie },
    ),
    env,
    params: {},
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await body(noCsrf)).error, "csrf_failed");

  // 13. Changing the password requires the CURRENT one.
  const newSalt = randomHex(16);
  const wrongCurrent = await passwordPost({
    request: post(
      "/api/superadmin/auth/password",
      {
        currentProof: await clientProof(OTHER_PASSWORD, setup.salt),
        salt: newSalt,
        iterations: CLIENT_ITERATIONS_MIN,
        proof: await clientProof(OTHER_PASSWORD, newSalt),
      },
      { Cookie: cookie, "X-CSRF-Token": csrf },
    ),
    env,
    params: {},
  });
  assert.equal(wrongCurrent.status, 401);
  assert.equal((await body(wrongCurrent)).error, "invalid_credentials");

  // 14. With the current password it succeeds and re-issues this session.
  const changed = await passwordPost({
    request: post(
      "/api/superadmin/auth/password",
      {
        currentProof: await clientProof(PASSWORD, setup.salt),
        salt: newSalt,
        iterations: CLIENT_ITERATIONS_MIN,
        proof: await clientProof(OTHER_PASSWORD, newSalt),
      },
      { Cookie: cookie, "X-CSRF-Token": csrf },
    ),
    env,
    params: {},
  });
  const changedBody = await body(changed);
  assert.equal(changed.status, 200, JSON.stringify(changedBody));
  assert.equal(changedBody.passwordGeneration, 2);
  const newCookie = cookieFrom(changed);

  // 15. The OLD session is dead - the password generation moved on.
  const oldSession = await sessionGet({
    request: get("/api/superadmin/auth/session", { Cookie: cookie }),
    env,
    params: {},
  });
  assert.equal(oldSession.status, 401);
  assert.equal((await body(oldSession)).error, "session_revoked");

  // 16. The old password no longer works; the new one does.
  const oldPassword = await runLogin(env, PASSWORD, setup.salt);
  assert.equal(oldPassword.status, 401);
  const newPassword = await runLogin(env, OTHER_PASSWORD, newSalt);
  assert.equal(newPassword.status, 200);
  const newSessionCookie = cookieFrom(newPassword);

  // 17. Sign out clears the cookie (fetch this session's CSRF token first).
  const fresh = await sessionGet({
    request: get("/api/superadmin/auth/session", { Cookie: newSessionCookie }),
    env,
    params: {},
  });
  assert.equal(fresh.status, 200, "the re-issued session must be live");
  const freshCsrf = String((await body(fresh)).csrfToken);

  const out = await logoutPost({
    request: post("/api/superadmin/auth/logout", {}, { Cookie: newSessionCookie, "X-CSRF-Token": freshCsrf }),
    env,
    params: {},
  });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);

  // 18. After sign-out the session is gone.
  const afterLogout = await sessionGet({
    request: get("/api/superadmin/auth/session", { Cookie: newSessionCookie }),
    env,
    params: {},
  });
  assert.equal(afterLogout.status, 401);
});

test("setup is rejected when the iteration count is too low", async () => {
  const env = makeEnv();
  const salt = randomHex(16);
  const proof = await clientProof(PASSWORD, salt);

  const res = await setupPost({
    request: post("/api/superadmin/auth/setup", {
      setupToken: TEST_SETUP_TOKEN,
      salt,
      iterations: CLIENT_ITERATIONS_MIN - 1,
      proof,
    }),
    env,
    params: {},
  });
  assert.equal(res.status, 400);
  assert.equal((await body(res)).error, "weak_derivation");
});

test("a missing setup token variable locks setup entirely", async () => {
  const env = makeEnv({ SUPER_ADMIN_SETUP_TOKEN: undefined });
  const { res } = await runSetup(env);
  assert.equal(res.status, 403);
  const body_ = await body(res);
  assert.equal(body_.error, "setup_forbidden");
  assert.match(
    String(body_.message),
    /has no SUPER_ADMIN_SETUP_TOKEN/,
    "with no variable the instruction must be to create one",
  );
});

test("every endpoint fails closed when the KV binding is absent", async () => {
  const env = makeEnv({ ADMIN_STORE: undefined });

  const challenge = await challengeGet({ request: get("/api/superadmin/auth/challenge"), env, params: {} });
  assert.equal(challenge.status, 503);
  const challengeBody = await body(challenge);
  assert.equal(challengeBody.error, "store_not_configured");
  assert.match(String(challengeBody.message), /ADMIN_STORE/, "says which binding to create");

  const setup = await runSetup(env);
  assert.equal(setup.res.status, 503);

  // An anonymous request is turned away before the store is touched at all...
  const anonGuard = await appGuard({ request: get("/superadmin/app/"), env, params: { path: [] } });
  assert.equal(anonGuard.status, 401);
  assert.equal((await body(anonGuard)).error, "access_denied");

  // ...and a correctly signed session still cannot resurrect the store.
  const { token } = await signSession({ sub: "superadmin", role: "superadmin", epoch: 1 }, TEST_SECRET, 3600);
  const signedGuard = await appGuard({
    request: get("/superadmin/app/", { Cookie: `${SESSION_COOKIE}=${token}` }),
    env,
    params: { path: [] },
  });
  assert.equal(signedGuard.status, 503, "a valid signature is not a substitute for the store");
  assert.equal((await body(signedGuard)).error, "store_not_configured");

  // The phase-3 routes answer the same way: a signed session still cannot
  // export a store that is not there, and a restore has nowhere to write.
  const exportRes = await backupEndpoint({
    request: get("/api/superadmin/backup", { Cookie: `${SESSION_COOKIE}=${token}` }),
    env,
    params: {},
  });
  assert.equal(exportRes.status, 503);
  assert.equal((await body(exportRes)).error, "store_not_configured");

  const restoreRes = await restoreEndpoint({
    request: post(
      "/api/superadmin/restore",
      { currentProof: "ab".repeat(32), backup: {} },
      { Cookie: `${SESSION_COOKIE}=${token}`, "X-CSRF-Token": "cd".repeat(32) },
    ),
    env,
    params: {},
  });
  assert.equal(restoreRes.status, 503);
  assert.equal((await body(restoreRes)).error, "store_not_configured");
});

test("a missing session secret fails closed on every endpoint", async () => {
  const env = makeEnv({ SUPER_ADMIN_SESSION_SECRET: undefined });

  // Setup only stores a verifier, so an account can exist while the signing
  // secret is absent - and that is exactly when it must not be usable.
  const setup = await runSetup(env);
  assert.equal(setup.res.status, 201, "setup itself does not need the secret");

  const login = await runLogin(env, PASSWORD, setup.salt);
  assert.equal(login.status, 503, "a session must not be issued without a signing secret");
  assert.equal((await body(login)).error, "server_misconfigured");

  const session = await sessionGet({ request: get("/api/superadmin/auth/session"), env, params: {} });
  assert.equal(session.status, 503);
});

test("the dashboard HTML is served only to a live session", async () => {
  const env = makeEnv();
  let assetRequests = 0;
  env.ASSETS = {
    async fetch(): Promise<Response> {
      assetRequests += 1;
      return new Response("<html>dashboard</html>", { headers: { "Content-Type": "text/html" } });
    },
  };

  // No session -> access denied, and the asset is never fetched.
  const anon = await appGuard({ request: get("/superadmin/app/"), env, params: { path: [] } });
  assert.equal(anon.status, 401);
  assert.equal((await body(anon)).error, "access_denied");
  assert.equal(assetRequests, 0, "the page must not be handed out unauthenticated");

  // Setup, sign in, and the same request now reaches the asset.
  const setup = await runSetup(env);
  const login = await runLogin(env, PASSWORD, setup.salt);
  const cookie = cookieFrom(login);

  const authed = await appGuard({
    request: get("/superadmin/app/", { Cookie: cookie }),
    env,
    params: { path: [] },
  });
  assert.equal(authed.status, 200);
  assert.equal(assetRequests, 1);
  assert.equal(await authed.text(), "<html>dashboard</html>");

  // Change the password: the session this guard just accepted becomes a
  // generation behind, and the same request is refused from then on.
  const sess = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: cookie }), env, params: {} });
  const sessBody = await body(sess);
  const changed = await passwordPost({
    request: post(
      "/api/superadmin/auth/password",
      {
        currentProof: await clientProof(PASSWORD, setup.salt),
        salt: randomHex(16),
        iterations: CLIENT_ITERATIONS_MIN,
        proof: await clientProof(OTHER_PASSWORD, randomHex(16)),
      },
      { Cookie: cookie, "X-CSRF-Token": String(sessBody.csrfToken) },
    ),
    env,
    params: {},
  });
  assert.equal(changed.status, 200, JSON.stringify(await body(changed)));

  const stale = await appGuard({
    request: get("/superadmin/app/", { Cookie: cookie }),
    env,
    params: { path: [] },
  });
  assert.equal(stale.status, 401, "an older generation must not reach the page");
  assert.equal(assetRequests, 1, "and must not trigger another asset fetch");
});

test("failed sign-ins are bounded per account and per address", async () => {
  const env = makeEnv();
  const setup = await runSetup(env);
  const attackerIp = "198.51.100.7";

  // A well-formed but wrong proof, reused for every attempt: these tests are
  // about counting, and deriving 600,000 iterations thirty times over would
  // only slow the suite down without changing a single assertion.
  const wrongProof = "ab".repeat(32);
  const attempt = (ip: string, proof = wrongProof) =>
    loginPost({ request: post("/api/superadmin/auth/login", { proof }, {}, ip), env, params: {} });

  // Eight wrong passwords are answered normally...
  for (let i = 0; i < 8; i++) {
    const res = await attempt(attackerIp);
    assert.equal(res.status, 401, `attempt ${i + 1} should be a plain refusal`);
    assert.equal((await body(res)).error, "invalid_credentials");
  }

  // ...the ninth is refused before the password is evaluated at all.
  const ninth = await attempt(attackerIp);
  assert.equal(ninth.status, 429);
  const ninthBody = await body(ninth);
  assert.equal(ninthBody.error, "rate_limited");
  assert.match(String(ninthBody.message), /failed sign-in/i);
  assert.ok(Number(ninth.headers.get("retry-after")) > 0, "carries Retry-After");

  // The lockout is account-wide on purpose: a fresh address presenting the
  // CORRECT password is still refused, which is what bounds a distributed
  // guesser instead of letting each source start a fresh budget.
  const correctElsewhere = await attempt("198.51.100.8", await clientProof(PASSWORD, setup.salt));
  assert.equal(correctElsewhere.status, 429, "guess-rate guard is per account, not per source");

  // Meanwhile the address counter kept counting through the lockout, so a
  // flood from one source is stopped on its own terms as well.
  let addressBlocked = false;
  for (let i = 0; i < 30 && !addressBlocked; i++) {
    const res = await attempt(attackerIp);
    const resBody = await body(res);
    if (res.status === 429 && /this address/.test(String(resBody.message))) addressBlocked = true;
  }
  assert.equal(addressBlocked, true, "the per-address limit must fire on its own eventually");

  // An unrelated address sees the same account-wide lockout: the guard is
  // keyed per counter, and this one is the account's (see the keying test
  // below, which shows the address counter staying independent).
  const bystander = await attempt("198.51.100.99");
  assert.equal(bystander.status, 429, "one account, one failure budget");
});

test("rate-limit counters are keyed independently and slide with time", () => {
  const now = 1_800_000_000_000;
  for (let i = 0; i < 5; i++) recordAttempt("addr:a", now);

  assert.equal(checkLimit("addr:a", 5, 60_000, now).ok, false, "at the limit");
  assert.equal(checkLimit("addr:b", 5, 60_000, now).ok, true, "another address has its own budget");

  // Time only moves forward here: a check that finds a bucket expired rewrites
  // it, so the assertions are ordered by the clock they use.
  assert.equal(checkLimit("addr:a", 5, 60_000, now + 59_000).ok, false, "still limited inside the window");
  assert.equal(checkLimit("addr:a", 5, 60_000, now + 61_000).ok, true, "the window slides");

  clearAttempts("addr:a");
  assert.equal(checkLimit("addr:a", 5, 60_000, now).ok, true, "clearing resets the budget");
});

test("responses never carry a cacheable auth body", async () => {
  const env = makeEnv();
  const res = await challengeGet({ request: get("/api/superadmin/auth/challenge"), env, params: {} });
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
});
