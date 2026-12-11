/* Phase 3: the backup file, and what a restore is allowed to do.
 *
 * The interesting assertions here are the negative ones, because a restore
 * is the most dangerous endpoint in the panel - it writes a caller-supplied
 * object straight into the store. So this file proves:
 *
 *   1. the export is READ-ONLY (a KV stand-in counts writes: an export costs
 *      exactly one, the audit entry for having happened, and a corrupt day is
 *      reported rather than copied aside);
 *   2. the file is validated field by field and refused BEFORE any write;
 *   3. the current password is required, and its failures draw on the same
 *      per-account budget as sign-in - otherwise a stolen session would be a
 *      second guessing oracle with its own allowance;
 *   4. a restore retires every earlier session, revives exactly what the file
 *      held (proved by changing the password and then restoring the old file
 *      back over it), and NEVER deletes a log day that is not in the file;
 *   5. no password or proof reaches the log, even though the file itself
 *      deliberately carries the verifier.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { onRequest as backupEndpoint } from "../../functions/api/superadmin/backup.ts";
import { onRequest as restoreEndpoint } from "../../functions/api/superadmin/restore.ts";
import { onRequestPost as setupPost } from "../../functions/api/superadmin/auth/setup.ts";
import { onRequestPost as loginPost } from "../../functions/api/superadmin/auth/login.ts";
import { onRequestPost as passwordPost } from "../../functions/api/superadmin/auth/password.ts";
import { onRequestGet as sessionGet } from "../../functions/api/superadmin/auth/session.ts";
import { collectAuditForBackup, dayKey, loadAudit, recordAudit } from "../../functions/lib/audit.ts";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MAX_BACKUP_EVENTS,
  validateBackup,
  type BackupFile,
} from "../../functions/lib/backup.ts";
import { pbkdf2Hex, randomHex } from "../../functions/lib/crypto.ts";
import { CLIENT_ITERATIONS_MIN } from "../../functions/lib/admin.ts";
import type { KVLike } from "../../functions/lib/store.ts";

import {
  TEST_IP,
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
const OTHER_PASSWORD = "a-completely-different-password";
const HOUR_MS = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-10T12:00:00Z");

async function clientProof(password: string, salt: string): Promise<string> {
  return pbkdf2Hex(password, salt, CLIENT_ITERATIONS_MIN);
}

/** KV stand-in that counts writes, so "an export costs one write" is measured. */
function countingKV(): KVLike & { writes: number; puts: string[] } {
  const map = new Map<string, string>();
  const stats = { writes: 0, puts: [] as string[] };
  return {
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
  const res = await attemptSignIn(env, salt, password, ip);
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status} ${JSON.stringify(await body(res))}`);
  return { cookie: cookieFrom(res) };
}

/** Sign-in that reports the refusal instead of throwing, for the negative cases. */
function attemptSignIn(env: ReturnType<typeof makeEnv>, salt: string, password: string, ip = TEST_IP) {
  return clientProof(password, salt).then((proof) =>
    loginPost({ request: post("/api/superadmin/auth/login", { proof }, {}, ip), env, params: {} }),
  );
}

async function csrfOf(env: ReturnType<typeof makeEnv>, cookie: string): Promise<string> {
  const res = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: cookie }), env, params: {} });
  return String((await body(res)).csrfToken);
}

function download(env: ReturnType<typeof makeEnv>, cookie: string, ip = TEST_IP) {
  return backupEndpoint({ request: get("/api/superadmin/backup", { Cookie: cookie }, ip), env, params: {} });
}

async function exportFile(env: ReturnType<typeof makeEnv>, cookie: string): Promise<BackupFile> {
  const res = await download(env, cookie);
  // Read the body once: a Response can only be consumed a single time.
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as BackupFile;
}

function restore(
  env: ReturnType<typeof makeEnv>,
  cookie: string,
  csrf: string,
  currentProof: string,
  backup: unknown,
  ip = TEST_IP,
) {
  return restoreEndpoint({
    request: post("/api/superadmin/restore", { currentProof, backup }, { Cookie: cookie, "X-CSRF-Token": csrf }, ip),
    env,
    params: {},
  });
}

/* ------------------------------------------------------------------ export */

test("the backup file carries the account and the log, and downloads as an attachment", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);

  // Anonymous: refused before a single key is read.
  const anon = await backupEndpoint({ request: get("/api/superadmin/backup"), env, params: {} });
  assert.equal(anon.status, 401);
  assert.equal((await body(anon)).error, "access_denied");

  // There is no method that writes through this route.
  const post = await backupEndpoint({
    request: new Request("https://irfanpdf.pages.dev/api/superadmin/backup", {
      method: "POST",
      headers: { Cookie: cookie, "CF-Connecting-IP": TEST_IP },
      body: "{}",
    }),
    env,
    params: {},
  });
  assert.equal(post.status, 405);
  assert.equal((await body(post)).error, "method_not_allowed");
  assert.equal(post.headers.get("allow"), "GET");

  const res = await download(env, cookie);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const disposition = res.headers.get("content-disposition") ?? "";
  assert.match(disposition, /^attachment; filename="irfanpdf-superadmin-backup-\d{4}-\d{2}-\d{2}\.json"$/);
  assert.match(res.headers.get("cache-control") ?? "", /no-store/, "the verifier must never be cached");

  const file = JSON.parse(text) as BackupFile;
  assert.equal(file.format, BACKUP_FORMAT);
  assert.equal(file.version, BACKUP_VERSION);
  assert.ok(!Number.isNaN(Date.parse(file.exportedAt)), "a readable export timestamp");

  assert.equal(file.account?.id, "superadmin");
  assert.match(file.account?.verifier ?? "", /^[0-9a-f]{64}$/i, "the credential the file exists to preserve");
  assert.equal(typeof file.account?.epoch, "number");

  const today = dayKey(Date.now()).slice("sa:audit:".length);
  assert.ok(file.audit.days.some((d) => d.day === today), "today's log is in the file");
  assert.ok(file.audit.totalEvents >= 1, "the sign-in that got us here is recorded");
  assert.equal(file.audit.truncated, false, "a fresh panel is nowhere near the event budget");
});

test("a download costs one KV write and never mutates the log it copies", async () => {
  const kv = countingKV();
  const env = makeEnv({ ADMIN_STORE: kv });
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const before = kv.writes;

  const file = await exportFile(env, cookie);

  assert.equal(kv.writes, before + 1, "exactly one write: the backup_created audit entry");
  assert.ok(!kv.puts.some((key) => key.includes(":corrupt")), "no side-key was written by the export");
  assert.equal(file.audit.corruptDays, 0, "a healthy log has nothing to report");
  assert.ok(!Number.isNaN(Date.parse(file.exportedAt)));
});

test("a damaged day is reported by the export, and preserved rather than overwritten", async () => {
  const kv = countingKV();
  const env = makeEnv({ ADMIN_STORE: kv });
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);

  // A damaged day, written before counting starts.
  const corruptKey = dayKey(Date.now());
  const damagedBytes = "{this is not json";
  await kv.put(corruptKey, damagedBytes);
  const before = kv.writes;

  const file = await exportFile(env, cookie);

  assert.equal(file.audit.corruptDays, 1, "and the unreadable day is reported, not hidden");
  assert.ok(
    !file.audit.days.some((d) => d.day === corruptKey.slice("sa:audit:".length)),
    "the damaged day is not passed off as an empty one",
  );

  // The export itself still wrote nothing: the two writes that followed are
  // recordAudit's own evidence preservation (copying the damaged bytes to a
  // side key BEFORE the new entry replaces them) plus the backup_created
  // entry. That is the log protecting itself, not the export editing it.
  assert.equal(kv.writes, before + 2, "one preservation, one audit entry");
  const preserved = await kv.get(`${corruptKey}:corrupt`);
  assert.equal(preserved, damagedBytes, "the damaged bytes were kept before anything overwrote them");
});

test("downloads are rate-limited so one session cannot drain the read budget", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);

  for (let i = 0; i < 10; i++) {
    const res = await download(env, cookie);
    assert.equal(res.status, 200, `download ${i + 1} should be allowed`);
  }
  const blocked = await download(env, cookie);
  assert.equal(blocked.status, 429);
  assert.equal((await body(blocked)).error, "rate_limited");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0, "carries Retry-After");

  // A different address has its own allowance: the limit is volumetric, not
  // a lockout of the account.
  const elsewhere = await download(env, cookie, "198.51.100.44");
  assert.equal(elsewhere.status, 200);
});

test("the export collector is bounded and stops at whole days", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  await signIn(env, salt);

  // Eight days at the log's own 400-event cap: 3,200 events, which is over
  // the 3,000 a file may carry.
  for (let day = 0; day < 8; day++) {
    for (let i = 0; i < 400; i++) {
      await recordAudit(
        env,
        { type: "login_success", actor: "superadmin", ip: TEST_IP },
        T0 - day * 24 * HOUR_MS + i,
      );
    }
  }

  const full = await collectAuditForBackup(env, T0);
  assert.equal(full.truncated, true, "the budget ran out");
  assert.ok(full.totalEvents <= MAX_BACKUP_EVENTS, `collected ${full.totalEvents}`);
  assert.ok(full.days.length < 8, `stopped after ${full.days.length} day(s), not all eight`);

  // Whole days only: no day is half-copied, so a restored day is a real day.
  for (const day of full.days) assert.ok(day.events.length > 0);

  // Days beyond the budget stay in KV - the export dropped nothing on disk.
  const page = await loadAudit(env, { days: 8, limit: 500, now: T0 });
  assert.equal(page.total, 8 * 400, "the log itself still holds every event");
  assert.equal(page.events.length, 500, "and a page still limits what it returns");
});

/* ----------------------------------------------------------------- restore */

test("restore is gated by session, method and CSRF", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const file = await exportFile(env, cookie);
  const proof = await clientProof(PASSWORD, salt);

  const anon = await restoreEndpoint({
    request: post("/api/superadmin/restore", { currentProof: proof, backup: file }),
    env,
    params: {},
  });
  assert.equal(anon.status, 401);
  assert.equal((await body(anon)).error, "access_denied");

  const wrongMethod = await restoreEndpoint({
    request: get("/api/superadmin/restore", { Cookie: cookie }),
    env,
    params: {},
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");

  const noCsrf = await restore(
    env,
    cookie,
    "",
    proof,
    file,
  );
  assert.equal(noCsrf.status, 403);
  assert.equal((await body(noCsrf)).error, "csrf_failed");
});

test("restore demands the current password and shares sign-in's failure budget", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const csrf = await csrfOf(env, cookie);
  const file = await exportFile(env, cookie);

  // A well-formed proof for the WRONG password: refused, and recorded as a
  // password rejection rather than as a restore problem.
  const wrongProof = await clientProof(OTHER_PASSWORD, salt);
  const refused = await restore(env, cookie, csrf, wrongProof, file);
  assert.equal(refused.status, 401);
  assert.equal((await body(refused)).error, "invalid_credentials");

  const page = await loadAudit(env, { days: 1, limit: 50 });
  const failure = page.events.find((e) => e.type === "login_failure");
  assert.ok(failure, "the refused attempt is in the log");
  assert.equal(failure?.detail, "password rejected");

  // Malformed proof: the same generic refusal, so the response never says
  // which of the two shapes was wrong.
  const malformed = await restore(env, cookie, csrf, "not-hex", file, "198.51.100.20");
  assert.equal(malformed.status, 401);
  assert.equal((await body(malformed)).error, "invalid_credentials");

  // Spread across addresses, the ACCOUNT budget is what stops it: a stolen
  // session must not become a distributed guessing oracle with a fresh
  // allowance per source.
  let blockedByAccount = false;
  for (let i = 0; i < 12 && !blockedByAccount; i++) {
    const res = await restore(env, cookie, csrf, wrongProof, file, `198.51.100.${100 + i}`);
    if (res.status === 429 && (await body(res)).error === "rate_limited") blockedByAccount = true;
  }
  assert.equal(blockedByAccount, true, "the shared per-account failure limit must fire");

  // Nothing was written: every refusal happened before the first put.
  const stillOriginal = await exportFile(env, cookie);
  assert.equal(stillOriginal.account?.gen, 1, "the account record was never touched");
});

test("restore attempts are rate-limited per address as well", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const csrf = await csrfOf(env, cookie);
  const proof = await clientProof(PASSWORD, salt);

  // Garbage files cost no password evaluation, so they are the clean way to
  // exercise the volumetric limit on its own: each is refused with 400 until
  // the address has used its allowance.
  for (let i = 0; i < 10; i++) {
    const res = await restore(env, cookie, csrf, proof, { not: "a backup" }, "198.51.100.60");
    assert.equal(res.status, 400, `attempt ${i + 1} should be a plain refusal`);
  }
  const blocked = await restore(env, cookie, csrf, proof, { not: "a backup" }, "198.51.100.60");
  assert.equal(blocked.status, 429);
  assert.equal((await body(blocked)).error, "rate_limited");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0, "carries Retry-After");

  // Another address is unaffected: this is a volumetric guard, not a lockout.
  const elsewhere = await restore(env, cookie, csrf, proof, { not: "a backup" }, "198.51.100.61");
  assert.equal(elsewhere.status, 400);
});

test("a restore writes the file back and retires every earlier session", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const csrf = await csrfOf(env, cookie);
  const file = await exportFile(env, cookie);

  const res = await restore(env, cookie, csrf, await clientProof(PASSWORD, salt), file);
  const resBody = await body(res);
  assert.equal(res.status, 200, JSON.stringify(resBody));
  assert.equal(resBody.ok, true);
  assert.equal(resBody.accountRestored, true);
  assert.ok((resBody.auditDaysRestored as number) >= 1, "the log came back too");
  assert.equal(resBody.writeFailures, 0, "no day failed to write");
  assert.match(res.headers.get("set-cookie") ?? "", /__Host-ipdf_sa=/, "a fresh session comes back with it");

  // The cookie used to perform the restore is dead on the very next request.
  const old = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: cookie }), env, params: {} });
  assert.equal(old.status, 401);
  assert.equal((await body(old)).error, "session_revoked");

  // The re-issued one works, and the password still signs in from scratch.
  const fresh = cookieFrom(res);
  const live = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: fresh }), env, params: {} });
  assert.equal(live.status, 200);

  const again = await signIn(env, salt);
  assert.ok(again.cookie.startsWith("__Host-ipdf_sa="), "the restored verifier still answers the password");

  // The restore itself is on the record, with nothing secret in it.
  const page = await loadAudit(env, { days: 1, limit: 50 });
  const applied = page.events.find((e) => e.type === "restore_applied");
  assert.ok(applied, "restore_applied is recorded");
  assert.match(applied?.detail ?? "", /account record replaced/);
  const logText = JSON.stringify(page.events);
  assert.ok(!logText.includes(PASSWORD), "the log has no password");
  assert.ok(!/[0-9a-f]{64}/i.test(logText), "the log has no 256-bit key material");
});

test("restoring an old file really revives the password it held", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);

  // Take the backup while the original password still works...
  const file = await exportFile(env, cookie);

  // ...then change the password, which retires the original for good.
  const newSalt = randomHex(16);
  const changed = await passwordPost({
    request: post(
      "/api/superadmin/auth/password",
      {
        currentProof: await clientProof(PASSWORD, salt),
        salt: newSalt,
        iterations: CLIENT_ITERATIONS_MIN,
        proof: await clientProof(OTHER_PASSWORD, newSalt),
      },
      { Cookie: cookie, "X-CSRF-Token": await csrfOf(env, cookie) },
    ),
    env,
    params: {},
  });
  assert.equal(changed.status, 200, JSON.stringify(await body(changed)));
  const live = cookieFrom(changed);

  const gone = await attemptSignIn(env, salt, PASSWORD);
  assert.equal(gone.status, 401, "the old password must really be dead before the restore");

  // Restore the earlier file, authorised with the password that is current
  // NOW - the file cannot be applied any other way.
  const res = await restore(env, live, await csrfOf(env, live), await clientProof(OTHER_PASSWORD, newSalt), file);
  assert.equal(res.status, 200, JSON.stringify(await body(res)));

  // The verifier the file carried is back on disk: the original password
  // signs in from scratch again...
  const revived = await attemptSignIn(env, salt, PASSWORD);
  assert.equal(revived.status, 200, JSON.stringify(await body(revived)));

  // ...and the password that was current before the restore no longer does,
  // because the file never contained it.
  const superseded = await attemptSignIn(env, salt, OTHER_PASSWORD, "198.51.100.77");
  assert.equal(superseded.status, 401);
});

test("restore refuses a malformed file before writing anything", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const csrf = await csrfOf(env, cookie);
  const good = await exportFile(env, cookie);
  const proof = await clientProof(PASSWORD, salt);

  const cases: Array<{ name: string; backup: unknown; matches: RegExp }> = [
    { name: "not an object", backup: "a string", matches: /not a JSON object/ },
    { name: "wrong format", backup: { ...good, format: "some-other-file" }, matches: /not a Super Admin backup/ },
    { name: "wrong version", backup: { ...good, version: 99 }, matches: /Unsupported backup version/ },
    { name: "no timestamp", backup: { ...good, exportedAt: "yesterday" }, matches: /exportedAt/ },
    {
      name: "broken account record",
      backup: { ...good, account: { ...(good.account as object), verifier: "short" } },
      matches: /account record/,
    },
    {
      name: "account with no epoch",
      backup: { ...good, account: { ...(good.account as object), epoch: undefined } },
      matches: /session epoch/,
    },
    {
      name: "day that is not a date",
      backup: { ...good, audit: { ...good.audit, days: [{ day: "10-12-2026", events: [] }] } },
      matches: /UTC date/,
    },
    {
      name: "duplicate day",
      backup: {
        ...good,
        audit: { ...good.audit, days: [{ day: "2026-12-10", events: [] }, { day: "2026-12-10", events: [] }] },
      },
      matches: /twice/,
    },
    {
      name: "event of an unknown type",
      backup: {
        ...good,
        audit: { ...good.audit, days: [{ day: "2026-12-10", events: [{ id: "a".repeat(8), at: 1, type: "made_up", actor: "x", ip: "1.2.3.4" }] }] },
      },
      matches: /expected shape/,
    },
    {
      name: "more events than a file may hold",
      backup: {
        ...good,
        audit: {
          ...good.audit,
          // Eight days at (just under) the log's own per-day cap: 3,200
          // events in total, so the FILE's budget is what must refuse it.
          days: Array.from({ length: 8 }, (_, d) => ({
            day: `2026-12-${String(4 + d).padStart(2, "0")}`,
            events: Array.from({ length: 400 }, (_, i) => ({
              id: `${d.toString(16)}${i.toString(16)}`.padEnd(16, "0"),
              at: i,
              type: "logout",
              actor: "superadmin",
              ip: "1.2.3.4",
            })),
          })),
        },
      },
      matches: /more than 3000 events/,
    },
  ];

  for (const [index, testCase] of cases.entries()) {
    // A fresh address per case: the volumetric limit must not eat the budget
    // for the checks that follow it.
    const res = await restore(env, cookie, csrf, proof, testCase.backup, `198.51.100.${200 + index}`);
    assert.equal(res.status, 400, `${testCase.name} must be refused`);
    const resBody = await body(res);
    assert.equal(resBody.error, "bad_backup", `${testCase.name}: ${JSON.stringify(resBody)}`);
    assert.match(String(resBody.message), testCase.matches, testCase.name);
  }

  // A file past the body limit never even reaches validation.
  const oversized = await restore(env, cookie, csrf, proof, { ...good, padding: "x".repeat(600 * 1024) }, "198.51.100.250");
  assert.equal(oversized.status, 400);
  assert.equal((await body(oversized)).error, "bad_request");

  // Ten refusals later the store is exactly as it started: no write happened.
  const after = await exportFile(env, cookie);
  assert.equal(after.account?.gen, 1);
  assert.equal(after.account?.epoch, good.account?.epoch, "the epoch did not move");
  const page = await loadAudit(env, { days: 1, limit: 100 });
  assert.equal(page.events.filter((e) => e.type === "restore_applied").length, 0, "not one restore got through");
});

test("a restore never deletes a log day that is not in the file", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const csrf = await csrfOf(env, cookie);

  // An older day of history, five days back.
  const oldDay = T0 - 5 * 24 * HOUR_MS;
  await recordAudit(env, { type: "setup", actor: "superadmin", ip: TEST_IP, detail: "an older entry" }, oldDay);
  const oldKey = dayKey(oldDay);

  const file = await exportFile(env, cookie);
  assert.ok(file.audit.days.some((d) => d.day === oldKey.slice("sa:audit:".length)), "the old day was exported");

  // Restore a copy that has been stripped down to a single day: the days it
  // does not mention must survive untouched, because this endpoint holds no
  // delete at all - a restore cannot be used to erase history.
  const partial = {
    ...file,
    audit: { ...file.audit, days: file.audit.days.filter((d) => d.day !== oldKey.slice("sa:audit:".length)) },
  };
  assert.ok(partial.audit.days.length >= 1, "the file still has today in it");

  const res = await restore(env, cookie, csrf, await clientProof(PASSWORD, salt), partial);
  const resBody = await body(res);
  assert.equal(res.status, 200, JSON.stringify(resBody));
  assert.ok((resBody.auditDaysRestored as number) >= 1);

  const store = env.ADMIN_STORE as unknown as { snapshot(): Map<string, string> };
  assert.ok(store.snapshot().has(oldKey), "the day left out of the file is still on disk");

  // The restore retired the session that performed it, so the next export
  // uses the one the response re-issued.
  const back = await exportFile(env, cookieFrom(res));
  assert.ok(back.audit.days.some((d) => d.day === oldKey.slice("sa:audit:".length)), "and it is in the next backup");
});

test("validateBackup accepts what the exporter produces and nothing looser", async () => {
  const env = makeEnv();
  const { salt } = await runSetup(env);
  const { cookie } = await signIn(env, salt);
  const file = await exportFile(env, cookie);

  // Round-trip through JSON, exactly as a download and re-upload would.
  const validated = validateBackup(JSON.parse(JSON.stringify(file)));
  assert.equal(validated.ok, true, validated.ok ? "" : validated.reason);

  // Null account is legal: a file may carry the log without a credential.
  const withoutAccount = validateBackup({ ...file, account: null });
  assert.equal(withoutAccount.ok, true);

  // But an absent audit section is not - a restore with nowhere to write the
  // log would silently do half the job.
  const noAudit = validateBackup({ ...file, audit: undefined });
  assert.equal(noAudit.ok, false);
  assert.match(noAudit.ok ? "" : noAudit.reason, /audit section/);

  // A record shape the store itself would reject is rejected here too, so a
  // backup can never put an unreadable record into KV.
  const badRecord = validateBackup({
    ...file,
    account: { ...(file.account as object), clientSalt: 12345 },
  });
  assert.equal(badRecord.ok, false);
  void salt;
});
