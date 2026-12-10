/* Phase 2: the activity log, the health check and the overview.
 *
 * Two things are being proved here beyond "the endpoints answer":
 *
 *   1. the log's write budget - coalescing, the daily cap and corrupt-day
 *      preservation are asserted against a KV stand-in that counts puts, so
 *      the 1,000-writes/day claim is measured rather than promised;
 *   2. the log is genuinely read-only - the endpoint refuses every method
 *      except GET, and no event carries password or key material.
 *
 * The clock is passed explicitly wherever a test needs one, so nothing here
 * depends on the day the suite happens to run.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  COALESCE_MS,
  MAX_EVENTS_PER_DAY,
  auditDiagnostics,
  dayKey,
  loadAudit,
  recordAudit,
} from "../../functions/lib/audit.ts";
import { onRequest as auditEndpoint } from "../../functions/api/superadmin/audit.ts";
import { onRequest as healthEndpoint } from "../../functions/api/superadmin/health.ts";
import { onRequest as overviewEndpoint } from "../../functions/api/superadmin/overview.ts";
import { onRequestPost as setupPost } from "../../functions/api/superadmin/auth/setup.ts";
import { onRequestPost as loginPost } from "../../functions/api/superadmin/auth/login.ts";
import { onRequestPost as logoutPost } from "../../functions/api/superadmin/auth/logout.ts";
import { onRequestGet as sessionGet } from "../../functions/api/superadmin/auth/session.ts";
import { onRequestPost as passwordPost } from "../../functions/api/superadmin/auth/password.ts";
import { pbkdf2Hex, randomHex } from "../../functions/lib/crypto.ts";
import { CLIENT_ITERATIONS_MIN } from "../../functions/lib/admin.ts";
import { SESSION_COOKIE, signSession } from "../../functions/lib/session.ts";
import type { KVLike } from "../../functions/lib/store.ts";

import {
  TEST_IP,
  TEST_SECRET,
  TEST_SETUP_TOKEN,
  body,
  cookieFrom,
  get,
  makeEnv,
  post,
  resetIsolateState,
} from "./helpers.ts";

beforeEach(resetIsolateState);

const PASSWORD = "a-perfectly-ordinary-password";
/** Fixed clock: a Wednesday, so dayKey() is stable and the tests are not. */
const T0 = Date.parse("2026-12-10T12:00:00Z");
const MINUTE = 60 * 1000;

async function clientProof(password: string, salt: string): Promise<string> {
  return pbkdf2Hex(password, salt, CLIENT_ITERATIONS_MIN);
}

/** KV stand-in that counts writes, so the quota claim can be measured. */
function countingKV(): KVLike & { writes: number; puts: string[] } {
  const map = new Map<string, string>();
  const stats = { writes: 0, puts: [] as string[] };
  const kv: KVLike & { writes: number; puts: string[] } = {
    async get(key: string): Promise<string | null> {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    async put(key: string, value: string): Promise<void> {
      stats.writes += 1;
      stats.puts.push(key);
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    get writes() {
      return stats.writes;
    },
    get puts() {
      return stats.puts;
    },
  };
  return kv;
}

async function runSetup(env: ReturnType<typeof makeEnv>, password = PASSWORD) {
  const salt = randomHex(16);
  const proof = await clientProof(password, salt);
  const res = await setupPost({
    request: post("/api/superadmin/auth/setup", {
      setupToken: TEST_SETUP_TOKEN,
      salt,
      iterations: CLIENT_ITERATIONS_MIN,
      proof,
    }),
    env,
    params: {},
  });
  return { res, salt };
}

async function signIn(env: ReturnType<typeof makeEnv>, salt: string, password = PASSWORD, ip = TEST_IP) {
  const res = await loginPost({
    request: post("/api/superadmin/auth/login", { proof: await clientProof(password, salt) }, {}, ip),
    env,
    params: {},
  });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status} ${JSON.stringify(await body(res))}`);
  return { res, cookie: cookieFrom(res) };
}

/* ------------------------------------------------------------------ store */

test("the activity log records events and reads them back newest first", async () => {
  const env = makeEnv({ ADMIN_STORE: countingKV() });

  await recordAudit(env, { type: "setup", actor: "superadmin", ip: TEST_IP, detail: "first-time setup completed" }, T0);
  await recordAudit(env, { type: "login_success", actor: "superadmin", ip: TEST_IP }, T0 + 5 * MINUTE);
  await recordAudit(env, { type: "logout", actor: "superadmin", ip: TEST_IP }, T0 + 6 * MINUTE);

  const page = await loadAudit(env, { now: T0 + 10 * MINUTE, days: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.events[0].type, "logout", "newest first");
  assert.equal(page.events[2].type, "setup");
  assert.equal(page.daysRead, 1);
  assert.equal(page.dropped, 0);

  const first = page.events[2];
  assert.equal(first.actor, "superadmin");
  assert.equal(first.ip, TEST_IP);
  assert.equal(first.at, T0);
  assert.match(first.id, /^[0-9a-f-]{36}$/, "every event has an id to point at");
  assert.equal(dayKey(first.at), "sa:audit:2026-12-10", "days are keyed in UTC");
});

test("noisy events coalesce into one write and carry their suppressed count", async () => {
  const kv = countingKV();
  const env = makeEnv({ ADMIN_STORE: kv });

  await recordAudit(env, { type: "login_failure", actor: "superadmin", ip: TEST_IP }, T0);
  assert.equal(kv.writes, 1, "the first event is written");

  // Inside the window: no write at all, the count waits in memory.
  await recordAudit(env, { type: "login_failure", actor: "superadmin", ip: TEST_IP }, T0 + MINUTE);
  await recordAudit(env, { type: "login_failure", actor: "superadmin", ip: TEST_IP }, T0 + 2 * MINUTE);
  assert.equal(kv.writes, 1, "two more failures cost zero writes");

  // After the window the next event is written and carries what it folded in.
  await recordAudit(
    env,
    { type: "login_failure", actor: "superadmin", ip: TEST_IP, detail: "password rejected" },
    T0 + COALESCE_MS + MINUTE,
  );
  assert.equal(kv.writes, 2, "one write for the whole burst");

  const page = await loadAudit(env, { now: T0 + COALESCE_MS + 2 * MINUTE, days: 1, type: "login_failure" });
  assert.equal(page.total, 2, "two stored events for four attempts");
  assert.equal(page.events[0].suppressed, 2, "the burst is counted, not discarded");

  // Quiet events are never coalesced: one write each, always.
  await recordAudit(env, { type: "login_success", actor: "superadmin", ip: TEST_IP }, T0 + 3 * MINUTE);
  await recordAudit(env, { type: "login_success", actor: "superadmin", ip: TEST_IP }, T0 + 4 * MINUTE);
  assert.equal(kv.writes, 4, "a sign-in is rare enough to record every time");
});

test("the daily cap drops events instead of growing a bucket without bound", async () => {
  const kv = countingKV();
  const env = makeEnv({ ADMIN_STORE: kv });

  for (let i = 0; i < MAX_EVENTS_PER_DAY; i++) {
    await recordAudit(env, { type: "login_success", actor: "superadmin", ip: TEST_IP }, T0 + i);
  }
  for (let i = 0; i < 5; i++) {
    await recordAudit(env, { type: "login_success", actor: "superadmin", ip: TEST_IP }, T0 + MAX_EVENTS_PER_DAY + i);
  }

  const page = await loadAudit(env, { now: T0 + MAX_EVENTS_PER_DAY + 10, days: 1, limit: 500 });
  assert.equal(page.events.length, MAX_EVENTS_PER_DAY, "the bucket stops growing at the cap");
  assert.equal(page.dropped, 5, "and reports exactly how many it could not store");
  assert.equal(auditDiagnostics().failures, 0, "reaching the cap is not a failure");
});

test("a corrupt day is preserved beside the log rather than overwritten", async () => {
  const kv = countingKV();
  const env = makeEnv({ ADMIN_STORE: kv });
  const key = dayKey(T0);
  await kv.put(key, "{not json at all");

  await recordAudit(env, { type: "login_success", actor: "superadmin", ip: TEST_IP }, T0);

  const side = await kv.get(`${key}:corrupt`);
  assert.equal(side, "{not json at all", "the damaged bytes survive for inspection");
  assert.equal(auditDiagnostics().corrupt, 1, "and the health check can see it");

  const page = await loadAudit(env, { now: T0, days: 1 });
  assert.equal(page.total, 1, "the day is usable again from the next event on");
});

/* --------------------------------------------------------------- endpoints */

test("the activity log endpoint is session-gated and read-only", async () => {
  const env = makeEnv();
  const { res: setupRes, salt } = await runSetup(env);
  assert.equal(setupRes.status, 201);
  const { cookie } = await signIn(env, salt);

  // Anonymous: refused before any log content is read.
  const anon = await auditEndpoint({ request: get("/api/superadmin/audit"), env, params: {} });
  assert.equal(anon.status, 401);
  assert.equal((await body(anon)).error, "access_denied");

  // Every method except GET is refused - there is no route that can write.
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await auditEndpoint({
      request: new Request("https://irfanpdf.pages.dev/api/superadmin/audit", {
        method,
        headers: { Cookie: cookie, "CF-Connecting-IP": TEST_IP },
        body: "{}",
      }),
      env,
      params: {},
    });
    assert.equal(res.status, 405, `${method} must not be able to touch the log`);
    assert.equal((await body(res)).error, "method_not_allowed");
    assert.equal(res.headers.get("allow"), "GET");
  }

  // Authenticated: the real log, marked read-only.
  const page = await auditEndpoint({
    request: get("/api/superadmin/audit?days=7&limit=50", { Cookie: cookie }),
    env,
    params: {},
  });
  assert.equal(page.status, 200);
  const pageBody = await body(page);
  assert.equal(pageBody.readOnly, true);
  assert.ok(Array.isArray(pageBody.events));
  assert.ok((pageBody.events as Array<{ type: string }>).length > 0, "the sign-in just happened");
  assert.match(page.headers.get("cache-control") ?? "", /no-store/);
});

test("the activity log endpoint filters by type and rejects unknown ones", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  await signIn(env, salt); // a second sign-in, so the filter has something to hide

  const onlyFailures = await auditEndpoint({
    request: get("/api/superadmin/audit?type=login_failure", { Cookie: cookie }),
    env,
    params: {},
  });
  const failuresBody = await body(onlyFailures);
  assert.equal(failuresBody.total, 0, "no wrong password was tried here");
  assert.deepEqual(failuresBody.events, []);

  const successes = await auditEndpoint({
    request: get("/api/superadmin/audit?type=login_success", { Cookie: cookie }),
    env,
    params: {},
  });
  const successBody = await body(successes);
  assert.ok((successBody.events as Array<{ type: string }>).every((e) => e.type === "login_success"));
  assert.ok((successBody.total as number) >= 2, "both sign-ins are there");

  const unknown = await auditEndpoint({
    request: get("/api/superadmin/audit?type=anything_goes", { Cookie: cookie }),
    env,
    params: {},
  });
  assert.equal(unknown.status, 400);
  assert.equal((await body(unknown)).error, "bad_request");
});

test("health reports real probes, not a fixed PASS", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);

  const anon = await healthEndpoint({ request: get("/api/superadmin/health"), env, params: {} });
  assert.equal(anon.status, 401, "diagnostics are not public");
  assert.equal((await body(anon)).error, "access_denied");

  const res = await healthEndpoint({ request: get("/api/superadmin/health", { Cookie: cookie }), env, params: {} });
  assert.equal(res.status, 200);
  const report = await body(res);
  const checks = report.checks as Array<{ id: string; status: string; detail: string }>;
  const summary = report.summary as { checks: number; failed: number; attention: number };

  assert.equal(report.ok, true, "nothing failed");
  assert.equal(summary.failed, 0);
  assert.equal(summary.checks, checks.length, "the summary matches the list");
  for (const check of checks) {
    assert.ok(["ok", "attention", "fail"].includes(check.status), `${check.id} has a real status`);
    assert.ok(check.detail.length > 10, `${check.id} explains itself`);
  }

  const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(byId.store_read.status, "ok");
  assert.match(byId.store_read.detail, /in \d+ ms/, "latency is measured, not asserted");
  assert.match(byId.session_secret.detail, /configured \(\d+ characters\)/, "length only, never the value");
  assert.equal(
    byId.setup_token.status,
    "attention",
    "the setup token is still set here - health says so instead of calling it fine",
  );
  assert.match(byId.rate_limiting.detail, /isolate/, "states the per-isolate scope");
  assert.equal(report.phase, 2);

  // Remove the setup token and the same check turns ok: statuses track reality.
  const afterToken = makeEnv({ ADMIN_STORE: env.ADMIN_STORE, SUPER_ADMIN_SETUP_TOKEN: undefined });
  const res2 = await healthEndpoint({ request: get("/api/superadmin/health", { Cookie: cookie }), env: afterToken, params: {} });
  const checks2 = (await body(res2)).checks as Array<{ id: string; status: string }>;
  assert.equal(checks2.find((c) => c.id === "setup_token")?.status, "ok");
});

test("health fails closed when the store itself is gone", async () => {
  const env = makeEnv({ ADMIN_STORE: undefined });

  // Anonymous: refused for want of a session, before the store is touched.
  const anon = await healthEndpoint({ request: get("/api/superadmin/health"), env, params: {} });
  assert.equal(anon.status, 401);
  assert.equal((await body(anon)).error, "access_denied");

  // A correctly signed session gets past that and still cannot read a store
  // that does not exist - the diagnostics answer 503 rather than inventing
  // an "all healthy" report with nothing behind it.
  const { token } = await signSession({ sub: "superadmin", role: "superadmin", epoch: 1 }, TEST_SECRET, 3600);
  const signed = await healthEndpoint({
    request: get("/api/superadmin/health", { Cookie: `${SESSION_COOKIE}=${token}` }),
    env,
    params: {},
  });
  assert.equal(signed.status, 503);
  assert.equal((await body(signed)).error, "store_not_configured");
});

test("overview reports the account and the activity that actually happened", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);

  const anon = await overviewEndpoint({ request: get("/api/superadmin/overview"), env, params: {} });
  assert.equal(anon.status, 401);

  const { cookie } = await signIn(env, salt);
  const res = await overviewEndpoint({ request: get("/api/superadmin/overview", { Cookie: cookie }), env, params: {} });
  assert.equal(res.status, 200);
  const report = await body(res);

  const account = report.account as Record<string, unknown>;
  assert.equal(account.id, "superadmin");
  assert.equal(account.passwordGeneration, 1);
  assert.ok(typeof account.createdAt === "number" && account.createdAt > 0, "a real creation stamp");

  const session = report.session as Record<string, unknown>;
  assert.equal(session.role, "superadmin");
  assert.ok((session.expiresAt as number) > (session.issuedAt as number));

  const activity = report.activity as Record<string, unknown>;
  assert.ok((activity.today as number) >= 1, "the sign-in just now is counted");
  assert.equal((activity.lastSignIn as { type: string }).type, "login_success");
  assert.equal(activity.lastFailure, null, "no wrong password was tried");

  // The page also refuses to be fetched any other way.
  const wrongMethod = await overviewEndpoint({
    request: new Request("https://irfanpdf.pages.dev/api/superadmin/overview", {
      method: "POST",
      headers: { Cookie: cookie, "CF-Connecting-IP": TEST_IP },
      body: "{}",
    }),
    env,
    params: {},
  });
  assert.equal(wrongMethod.status, 405);
});

test("no password or key material is ever written to the log", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);

  // A wrong password, a password change and a sign-out: the three moments
  // where a careless log would leak something.
  await loginPost({
    request: post("/api/superadmin/auth/login", { proof: "cd".repeat(32) }, {}, TEST_IP),
    env,
    params: {},
  });

  const session = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: cookie }), env, params: {} });
  const csrf = String((await body(session)).csrfToken);
  const nextSalt = randomHex(16);
  const changed = await passwordPost({
    request: post(
      "/api/superadmin/auth/password",
      {
        currentProof: await clientProof(PASSWORD, salt),
        salt: nextSalt,
        iterations: CLIENT_ITERATIONS_MIN,
        proof: await clientProof("a-second-ordinary-password", nextSalt),
      },
      { Cookie: cookie, "X-CSRF-Token": csrf },
    ),
    env,
    params: {},
  });
  assert.equal(changed.status, 200, JSON.stringify(await body(changed)));
  // The password change re-issues this session; the old cookie is retired by
  // design, so everything after this point uses the new one.
  const live = cookieFrom(changed);

  const fresh = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: live }), env, params: {} });
  const freshCsrf = String((await body(fresh)).csrfToken);
  await logoutPost({
    request: post("/api/superadmin/auth/logout", {}, { Cookie: live, "X-CSRF-Token": freshCsrf }),
    env,
    params: {},
  });

  // Dump every stored value: the log, the account record and anything else.
  const store = env.ADMIN_STORE as unknown as { snapshot(): Map<string, string> };
  const everything = [...store.snapshot().values()].join("\n");

  assert.ok(!everything.includes(PASSWORD), "the password itself never reaches storage in the clear");
  assert.ok(!everything.includes(await clientProof(PASSWORD, salt)), "nor the derived proof");

  const page = await loadAudit(env, { days: 1, limit: 500 });
  const logText = JSON.stringify(page.events);
  assert.ok(!logText.includes(PASSWORD), "the log has no password");
  assert.ok(!/[0-9a-f]{64}/i.test(logText), "the log holds no 256-bit key material");
  const types = page.events.map((event) => event.type);
  assert.ok(types.includes("login_failure"), "the refused attempt is recorded");
  assert.ok(types.includes("password_change"), "so is the password change");
  assert.ok(types.includes("logout"), "and the sign-out");
  assert.equal(auditDiagnostics().failures, 0, "every one of those writes succeeded");
});
