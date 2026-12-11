/* End-to-end verifier for the Super Admin surface (phases 1 to 3).
 *
 * Usage:
 *   node scripts/verify-superadmin.mjs [baseUrl]
 *
 *   SUPER_ADMIN_SETUP_TOKEN   required only when the panel has not been set up yet
 *   SA_PASSWORD               password to sign in with (defaults to the local dev one)
 *
 * What it proves, in order: the public site still answers, the sign-in page is
 * reachable, the dashboard HTML and every API route refuse an anonymous caller,
 * setup cannot be claimed twice or without the token, a wrong password is a
 * generic 401, a right password yields a session that opens the dashboard,
 * the phase-2 data endpoints (health, overview, activity log) are gated and
 * report real measurements, the log cannot be written through its own API,
 * the phase-3 backup downloads as a real dated file and the restore endpoint
 * refuses every unauthorised shape (no session, no CSRF, wrong password,
 * foreign file) before applying a valid one, and sign-out really revokes the
 * resulting session afterwards.
 *
 * IT PERFORMS ONE REAL RESTORE. The round-trip writes the file it just
 * downloaded back into the store - the same content, so nothing is lost - and
 * that moves the session epoch, which signs out every other session and
 * re-issues this one. The activity log gains a real `backup_created` and
 * `restore_applied` entry, which is the point: they are measured, not mocked.
 *
 * Exits non-zero if any check fails, so it can be used as a post-deploy smoke
 * test exactly like crawl.js. Nothing here writes to the repository.
 */
const BASE = (process.argv[2] || "http://127.0.0.1:8790").replace(/\/$/, "");
const SETUP_TOKEN = process.env.SUPER_ADMIN_SETUP_TOKEN || "";
const PASSWORD = process.env.SA_PASSWORD || "local-dev-password-0123456789";
const COOKIE_NAME = "__Host-ipdf_sa";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `  -- ${detail}` : ""}`);
}

const enc = new TextEncoder();
function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function unhex(str) {
  const out = new Uint8Array(str.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(str.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** K = PBKDF2(password, salt, iterations) - the browser's half of the protocol. */
async function derive(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unhex(saltHex), iterations },
    key,
    256,
  );
  return hex(bits);
}

function cookieOf(res) {
  const raw = res.headers.get("set-cookie");
  if (!raw) return null;
  const pair = raw.split(";")[0];
  return pair.startsWith(`${COOKIE_NAME}=`) ? pair : null;
}

async function call(path, { method = "GET", body, cookie, csrf } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers["X-CSRF-Token"] = csrf;
  const res = await fetch(path.startsWith("http") ? path : `${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* HTML or plain text - fine */
  }
  return { status: res.status, headers: res.headers, text, body: parsed, cookie: cookieOf(res) };
}

async function main() {
  // 1. The public site is untouched.
  const home = await call("/");
  check("public site still answers 200", home.status === 200, `got ${home.status}`);
  check("public home still carries its title", /<title>[^<]+<\/title>/.test(home.text));

  // 2. The sign-in page exists and is not linked from the site.
  const login = await call("/superadmin/");
  check("/superadmin/ serves the sign-in page", login.status === 200, `got ${login.status}`);
  const linked = ["", "/features/", "/docs/", "/download/", "/security/"];
  let leaked = false;
  for (const page of linked) {
    const r = await call(page || "/");
    if (r.text.toLowerCase().includes("superadmin")) leaked = true;
  }
  check("no public page mentions the admin route", !leaked);

  const robots = await call("/robots.txt");
  check(
    "robots.txt disallows the admin routes",
    robots.status === 200 &&
      robots.text.includes("Disallow: /superadmin/") &&
      robots.text.includes("Disallow: /api/superadmin/"),
  );

  // 3. Anonymous callers are refused everywhere that matters.
  const anonPage = await call("/superadmin/app/");
  check(
    "dashboard HTML refuses an anonymous request",
    anonPage.status === 401 && anonPage.body?.error === "access_denied",
    `got ${anonPage.status} ${JSON.stringify(anonPage.body)}`,
  );
  check(
    "the refusal carries no store or stack detail",
    !/at |workerd|ADMIN_STORE|undefined/.test(anonPage.text),
  );

  const anonSession = await call("/api/superadmin/auth/session");
  check(
    "session endpoint refuses an anonymous request",
    anonSession.status === 401 && anonSession.body?.error === "access_denied",
    `got ${anonSession.status}`,
  );
  check(
    "auth responses are never cacheable",
    (anonSession.headers.get("cache-control") || "").includes("no-store"),
  );

  // 3b. Naming the exported file directly must not slip past the guard: the
  // catch-all covers every segment under /superadmin/app/, including the
  // slash-less form and the RSC payloads Next writes beside the HTML.
  for (const bypass of [
    "/superadmin/app",
    "/superadmin/app/index.html",
    "/superadmin/app/index.txt",
  ]) {
    const r = await call(bypass);
    check(
      `direct path ${bypass} is refused`,
      r.status === 401 && r.body?.error === "access_denied",
      `got ${r.status} ${JSON.stringify(r.body)}`,
    );
  }

  // 4. Setup: gated by the token, and never twice.
  let challenge = await call("/api/superadmin/auth/challenge");
  check("challenge answers 200", challenge.status === 200, `got ${challenge.status}`);
  const needsSetup = challenge.body?.setupRequired === true;

  if (needsSetup) {
    if (!SETUP_TOKEN) {
      check("setup available but SUPER_ADMIN_SETUP_TOKEN not supplied", false, "set the variable to continue");
      return;
    }
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const iterations = 600000;
    const proof = await derive(PASSWORD, salt, iterations);

    const bad = await call("/api/superadmin/auth/setup", {
      method: "POST",
      body: { setupToken: "definitely-not-the-token", salt, iterations, proof },
    });
    check("setup refuses the wrong token", bad.status === 403, `got ${bad.status}`);

    const good = await call("/api/superadmin/auth/setup", {
      method: "POST",
      body: { setupToken: SETUP_TOKEN, salt, iterations, proof },
    });
    check("setup succeeds with the right token", good.status === 201, `got ${good.status} ${JSON.stringify(good.body)}`);
    if (good.status !== 201) return;
  } else {
    check("setup is already complete", true);
    // The account exists, so setup can never create another one. The token is
    // checked before the account record, so a wrong token answers 403 and a
    // right one would answer 409 - either way the refusal is what matters,
    // and it is the one part of the gate provable without the password.
    const repeat = await call("/api/superadmin/auth/setup", {
      method: "POST",
      body: { setupToken: "definitely-not-the-token", salt: hex(crypto.getRandomValues(new Uint8Array(16))), iterations: 600000, proof: "00".repeat(32) },
    });
    check(
      "a second setup attempt is refused",
      (repeat.status === 403 || repeat.status === 409) && repeat.status !== 201,
      `got ${repeat.status} ${JSON.stringify(repeat.body)}`,
    );
  }

  // 5. Sign-in: a wrong password is indistinguishable from any other refusal.
  challenge = await call("/api/superadmin/auth/challenge");
  const clientSalt = challenge.body?.clientSalt;
  const clientIterations = challenge.body?.clientIterations;
  check(
    "challenge hands out the stored derivation parameters",
    typeof clientSalt === "string" && typeof clientIterations === "number",
    JSON.stringify(challenge.body),
  );
  if (typeof clientSalt !== "string") return;

  const wrongProof = await derive(`${PASSWORD}-wrong`, clientSalt, clientIterations);
  const wrong = await call("/api/superadmin/auth/login", { method: "POST", body: { proof: wrongProof } });
  check(
    "wrong password is a generic 401 with no cookie",
    wrong.status === 401 && wrong.body?.error === "invalid_credentials" && !wrong.cookie,
    `got ${wrong.status} ${JSON.stringify(wrong.body)}`,
  );

  // 6. The right password opens the panel.
  const proof = await derive(PASSWORD, clientSalt, clientIterations);
  const good = await call("/api/superadmin/auth/login", { method: "POST", body: { proof } });
  check("correct password signs in", good.status === 200, `got ${good.status} ${JSON.stringify(good.body)}`);
  if (good.status !== 200) return;
  // Both are reassigned by the phase-3 restore below, which moves the session
  // epoch and hands back a fresh cookie and CSRF token.
  let cookie = good.cookie;
  check("session cookie is __Host- prefixed, HttpOnly, Secure, Strict", Boolean(cookie) && /HttpOnly/i.test(good.headers.get("set-cookie") || "") && /Secure/i.test(good.headers.get("set-cookie") || "") && /SameSite=Strict/i.test(good.headers.get("set-cookie") || ""));

  const session = await call("/api/superadmin/auth/session", { cookie });
  let csrf = session.body?.csrfToken;
  check(
    "session endpoint identifies the account and yields a CSRF token",
    session.status === 200 && session.body?.authenticated === true && typeof csrf === "string" && csrf.length === 64,
    `got ${session.status} ${JSON.stringify(session.body)}`,
  );

  const guarded = await call("/superadmin/app/", { cookie });
  check(
    "dashboard HTML is served to a live session",
    guarded.status === 200 && guarded.text.includes("Super Admin"),
    `got ${guarded.status}`,
  );
  const guardedDirect = await call("/superadmin/app/index.html", { cookie });
  // Cloudflare normalizes bare .html URLs to the directory form with a 308;
  // the guard runs before that redirect (an anonymous caller gets 401, not a
  // redirect), so follow it and confirm the destination really is the page.
  let directOk = guardedDirect.status === 200;
  let directDetail = `got ${guardedDirect.status}`;
  if (guardedDirect.status === 308) {
    const location = guardedDirect.headers.get("location") || "";
    const dest = location.startsWith(BASE) ? location.slice(BASE.length) : location;
    directOk = dest.startsWith("/superadmin/app");
    const followed = await call(location, { cookie });
    directOk = directOk && followed.status === 200 && followed.text.includes("Super Admin");
    directDetail = `308 -> ${dest} -> ${followed.status}`;
  }
  check("the same direct file path is served to a live session", directOk, directDetail);

  // 7. A write without the CSRF header is refused even with a good session.
  const noCsrf = await call("/api/superadmin/auth/logout", { method: "POST", cookie });
  check("write without the CSRF token is refused", noCsrf.status === 403, `got ${noCsrf.status}`);

  // 7b. Phase 2: the dashboard's data endpoints behave the same way.
  for (const route of ["/api/superadmin/health", "/api/superadmin/overview", "/api/superadmin/audit"]) {
    const r = await call(route);
    check(
      `${route} refuses an anonymous request`,
      r.status === 401 && r.body?.error === "access_denied",
      `got ${r.status} ${JSON.stringify(r.body)}`,
    );
  }

  const health = await call("/api/superadmin/health", { cookie });
  const checks = Array.isArray(health.body?.checks) ? health.body.checks : null;
  check(
    "health reports measured checks, not a fixed PASS",
    health.status === 200 && health.body?.ok === true && checks !== null && checks.length >= 6,
    `got ${health.status} ${JSON.stringify(health.body).slice(0, 200)}`,
  );
  if (checks) {
    const storeRead = checks.find((c) => c && c.id === "store_read");
    check(
      "health includes a measured store latency",
      Boolean(storeRead) && /in \d+ ms/.test(String(storeRead.detail)),
      JSON.stringify(storeRead),
    );
    const bad = checks.filter((c) => c && !["ok", "attention", "fail"].includes(c.status));
    check("every health check carries a real status", bad.length === 0, JSON.stringify(bad));
  }

  const overview = await call("/api/superadmin/overview", { cookie });
  const activity = overview.body?.activity;
  check(
    "overview answers with the real account and activity",
    overview.status === 200 &&
      overview.body?.account?.id === "superadmin" &&
      typeof overview.body?.account?.createdAt === "number" &&
      activity?.lastSignIn?.type === "login_success",
    `got ${overview.status} ${JSON.stringify(overview.body).slice(0, 200)}`,
  );

  const log = await call("/api/superadmin/audit?days=7&limit=50", { cookie });
  const logEvents = Array.isArray(log.body?.events) ? log.body.events : [];
  check(
    "the activity log answers read-only with the sign-in recorded",
    log.status === 200 &&
      log.body?.readOnly === true &&
      logEvents.some((e) => e && e.type === "login_success"),
    `got ${log.status} ${JSON.stringify(log.body).slice(0, 200)}`,
  );

  const logWrite = await call("/api/superadmin/audit", { method: "POST", cookie, csrf, body: { type: "login_success" } });
  check(
    "the log refuses every attempt to write it",
    logWrite.status === 405 && logWrite.body?.error === "method_not_allowed" && logWrite.headers.get("allow") === "GET",
    `got ${logWrite.status} ${JSON.stringify(logWrite.body)}`,
  );

  const badType = await call("/api/superadmin/audit?type=not_a_type", { cookie });
  check(
    "an unknown event type is rejected",
    badType.status === 400 && badType.body?.error === "bad_request",
    `got ${badType.status}`,
  );

  // 7c. Phase 3: the backup file and the restore that consumes it.
  const backupAnon = await call("/api/superadmin/backup");
  check(
    "backup export refuses an anonymous request",
    backupAnon.status === 401 && backupAnon.body?.error === "access_denied",
    `got ${backupAnon.status} ${JSON.stringify(backupAnon.body)}`,
  );
  const restoreAnon = await call("/api/superadmin/restore", {
    method: "POST",
    body: { currentProof: "00".repeat(32), backup: {} },
  });
  check(
    "restore refuses an anonymous request",
    restoreAnon.status === 401 && restoreAnon.body?.error === "access_denied",
    `got ${restoreAnon.status} ${JSON.stringify(restoreAnon.body)}`,
  );

  const backupPost = await call("/api/superadmin/backup", { method: "POST", cookie, csrf, body: {} });
  check(
    "the export route exposes no write method",
    backupPost.status === 405 && backupPost.headers.get("allow") === "GET",
    `got ${backupPost.status} ${JSON.stringify(backupPost.body)}`,
  );

  const backup = await call("/api/superadmin/backup", { cookie });
  const file = backup.body;
  check(
    "a backup downloads as a dated attachment that is never cached",
    backup.status === 200 &&
      /^attachment; filename="irfanpdf-superadmin-backup-\d{4}-\d{2}-\d{2}\.json"$/.test(
        backup.headers.get("content-disposition") || "",
      ) &&
      (backup.headers.get("cache-control") || "").includes("no-store"),
    `got ${backup.status} ${backup.headers.get("content-disposition")}`,
  );
  check(
    "the file carries this build's header, the account record and the log",
    file?.format === "irfanpdf-superadmin-backup" &&
      file?.version === 1 &&
      typeof file?.exportedAt === "string" &&
      !Number.isNaN(Date.parse(file.exportedAt)) &&
      file?.account?.id === "superadmin" &&
      /^[0-9a-f]{64}$/i.test(String(file?.account?.verifier || "")) &&
      typeof file?.account?.epoch === "number" &&
      Array.isArray(file?.audit?.days) &&
      typeof file?.audit?.totalEvents === "number" &&
      typeof file?.audit?.truncated === "boolean",
    JSON.stringify(file).slice(0, 240),
  );

  // The download itself is on the record before anything is restored.
  const logAfterBackup = await call("/api/superadmin/audit?days=7&limit=100", { cookie });
  const afterBackupTypes = (Array.isArray(logAfterBackup.body?.events) ? logAfterBackup.body.events : []).map(
    (e) => e && e.type,
  );
  check(
    "the download is recorded as backup_created",
    logAfterBackup.status === 200 && afterBackupTypes.includes("backup_created"),
    `got ${logAfterBackup.status} types=${JSON.stringify([...new Set(afterBackupTypes)])}`,
  );

  const restoreNoCsrf = await call("/api/superadmin/restore", {
    method: "POST",
    cookie,
    body: { currentProof: proof, backup: file },
  });
  check(
    "restore without the CSRF token is refused",
    restoreNoCsrf.status === 403 && restoreNoCsrf.body?.error === "csrf_failed",
    `got ${restoreNoCsrf.status} ${JSON.stringify(restoreNoCsrf.body)}`,
  );

  // A wrong password is refused with 401 - which also proves the FILE passed
  // validation first, because a file that fails validation answers 400.
  const restoreWrong = await call("/api/superadmin/restore", {
    method: "POST",
    cookie,
    csrf,
    body: { currentProof: wrongProof, backup: file },
  });
  check(
    "restore demands the current password",
    restoreWrong.status === 401 && restoreWrong.body?.error === "invalid_credentials",
    `got ${restoreWrong.status} ${JSON.stringify(restoreWrong.body)}`,
  );

  const restoreBad = await call("/api/superadmin/restore", {
    method: "POST",
    cookie,
    csrf,
    body: { currentProof: proof, backup: { format: "something-else", version: 1 } },
  });
  check(
    "a file that is not a backup is refused outright",
    restoreBad.status === 400 && restoreBad.body?.error === "bad_backup",
    `got ${restoreBad.status} ${JSON.stringify(restoreBad.body)}`,
  );

  const restoreOk = await call("/api/superadmin/restore", {
    method: "POST",
    cookie,
    csrf,
    body: { currentProof: proof, backup: file },
  });
  check(
    "a valid backup restores and re-issues the session",
    restoreOk.status === 200 &&
      restoreOk.body?.ok === true &&
      typeof restoreOk.body?.auditDaysRestored === "number" &&
      typeof restoreOk.body?.writeFailures === "number" &&
      Boolean(restoreOk.cookie),
    `got ${restoreOk.status} ${JSON.stringify(restoreOk.body)}`,
  );
  if (restoreOk.status !== 200 || !restoreOk.cookie) return;

  const retired = await call("/api/superadmin/auth/session", { cookie });
  check(
    "the session that performed the restore is retired",
    retired.status === 401 && retired.body?.error === "session_revoked",
    `got ${retired.status} ${JSON.stringify(retired.body)}`,
  );

  // Everything after this point runs on the re-issued session: the restore
  // moved the epoch, so both the cookie and the CSRF token changed with it.
  cookie = restoreOk.cookie;
  csrf = restoreOk.body.csrfToken;

  const reissued = await call("/api/superadmin/auth/session", { cookie });
  check(
    "the re-issued session opens the panel again",
    reissued.status === 200 && reissued.body?.authenticated === true,
    `got ${reissued.status} ${JSON.stringify(reissued.body)}`,
  );

  const logAfter = await call("/api/superadmin/audit?days=7&limit=100", { cookie });
  const seenTypes = (Array.isArray(logAfter.body?.events) ? logAfter.body.events : []).map((e) => e && e.type);
  // Only restore_applied is required here: restoring the log rolls it back to
  // the export point, so the backup_created entry written AFTER the file was
  // collected goes with it. The restore of its own doing is recorded after
  // the file is applied, which is why it survives.
  check(
    "the restore is on the activity record",
    logAfter.status === 200 && seenTypes.includes("restore_applied"),
    `got ${logAfter.status} types=${JSON.stringify([...new Set(seenTypes)])}`,
  );
  check(
    "neither the password nor key material reaches the log",
    !logAfter.text.includes(PASSWORD) && !/[0-9a-f]{64}/i.test(logAfter.text),
  );

  // 8. Sign-out revokes the session everywhere, not just in this tab.
  const out = await call("/api/superadmin/auth/logout", { method: "POST", cookie, csrf });
  check("sign-out succeeds and clears the cookie", out.status === 200 && /Max-Age=0/i.test(out.headers.get("set-cookie") || ""), `got ${out.status}`);
  const after = await call("/api/superadmin/auth/session", { cookie });
  check(
    "the old session is refused after sign-out",
    after.status === 401 && after.body?.error === "session_revoked",
    `got ${after.status} ${JSON.stringify(after.body)}`,
  );
  const afterPage = await call("/superadmin/app/", { cookie });
  check("dashboard HTML is refused again after sign-out", afterPage.status === 401, `got ${afterPage.status}`);
}

main()
  .catch((error) => {
    check("verifier ran to completion", false, String(error && error.message ? error.message : error));
  })
  .finally(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
    process.exit(failed.length ? 1 : 0);
  });
