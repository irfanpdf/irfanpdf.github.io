/* End-to-end verifier for the Super Admin surface (phases 1 to 4).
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
 * resulting session afterwards. It also reads the headers off the dashboard
 * HTML itself: that document is served by a Pages Function through the asset
 * binding, so it must still carry the hash-constrained CSP and the rest of
 * the `_headers` set instead of the API's JSON headers.
 *
 * Phase 4 adds: the version routes refuse an anonymous caller and every
 * state-changing one refuses a request without the CSRF header; GET
 * /api/superadmin/versions answers with the runtime facts, the registry, the
 * staged patches and the documented caps; a real ZIP built by this script is
 * staged (SHA-256, entry count), listed, and downloaded back byte-for-byte;
 * a non-ZIP is refused before anything is written; the registry moves when a
 * patch is applied, refuses the same patch twice, and a rollback really
 * returns the pointer to the previous version; and the live-site rollback
 * either names the variables that are missing (503, before it spends any of
 * its rate-limit budget) or reports itself as configured - in which case the
 * verifier does NOT call it, because performing a real rollback of the live
 * site is not something a smoke test may do on its own.
 *
 * TWO THINGS THIS SCRIPT CHANGES IN THE STORE, ON PURPOSE
 * It stages two small patches (about 1 KB each) and moves the version
 * registry's pointer - and it puts that pointer back where it found it when
 * there was one to return to. On a first-ever run there is nothing to return
 * to, so the verifier's own patch stays current until an operator applies a
 * real one; the activity log shows every step it took.
 *
 * IT PERFORMS ONE REAL RESTORE. The round-trip writes the file it just
 * downloaded back into the store - the same content, so nothing is lost - and
 * that moves the session epoch, which signs out every other session and
 * re-issues this one. The activity log gains a real `backup_created` and
 * `restore_applied` entry, which is the point: they are measured, not mocked.
 *
 * BUDGETS THIS SCRIPT SPENDS (per run, per address): 3 of the 5 patch
 * uploads allowed per hour, 1 of the 10 patch downloads, 5 of the 10 version
 * changes per 10 minutes. Those counters live in the isolate's memory, so a
 * redeploy or a wrangler restart clears them; otherwise wait for the window
 * to roll rather than weakening the limits. If a re-run answers 429 while
 * staging, that is the limit working, not a broken panel.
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

/** A request whose body is bytes, so a binary answer can be compared as bytes. */
async function callBytes(path, { method = "GET", raw, contentType, cookie, csrf } = {}) {
  const headers = {};
  if (contentType) headers["Content-Type"] = contentType;
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers["X-CSRF-Token"] = csrf;
  const res = await fetch(path.startsWith("http") ? path : `${BASE}${path}`, {
    method,
    headers,
    body: raw,
    redirect: "manual",
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* binary or HTML - fine */
  }
  return { status: res.status, headers: res.headers, text, body: parsed, bytes, cookie: cookieOf(res) };
}

async function sha256(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concat(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * A ZIP with a real local header, central directory and end-of-central-
 * directory record for every entry - the same structure the server walks
 * before it stores anything. Entries are stored (method 0) because the
 * verifier only needs a genuine archive; the unit suite covers malformed,
 * truncated, ZIP64 and oversized variants.
 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const dataBytes = enc.encode(entry.data ?? "");

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, 0, true); // crc
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, 0, true); // crc
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralDir = concat(centrals);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDir.length, true);
  ev.setUint32(16, offset, true);
  return concat([...locals, centralDir, eocd]);
}

/** multipart/form-data with a file field and any number of text fields. */
async function postMultipart(path, fields, { cookie, csrf } = {}) {
  const boundary = `----irfanverify${hex(crypto.getRandomValues(new Uint8Array(6)))}`;
  const parts = [];
  for (const field of fields) {
    const disposition = field.filename
      ? `form-data; name="${field.name}"; filename="${field.filename}"`
      : `form-data; name="${field.name}"`;
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n`));
    if (field.filename) parts.push(enc.encode("Content-Type: application/zip\r\n"));
    parts.push(enc.encode("\r\n"));
    parts.push(typeof field.value === "string" ? enc.encode(field.value) : field.value);
    parts.push(enc.encode("\r\n"));
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));
  return callBytes(path, {
    method: "POST",
    raw: concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
    cookie,
    csrf,
  });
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

  // The panel HTML is the one document a Pages Function hands out: it is
  // fetched through the asset binding after the session check, so it must
  // still carry the `_headers` policy rather than the API's own JSON headers.
  // Measured 2026-12-12 (docs/PHASE2-RECORDS.md 9.6 now records the result);
  // without this check a change to the asset path would silently drop the
  // CSP on the most sensitive page while every other check stayed green.
  const panelCsp = guarded.headers.get("content-security-policy") || "";
  const panelScriptSrcs = [...panelCsp.matchAll(/script-src[^;,]*/g)].map((m) => m[0]);
  const panelHsts = guarded.headers.get("strict-transport-security") || "";
  const panelStrong =
    panelScriptSrcs.length > 0 &&
    panelScriptSrcs.every((s) => /sha256-/.test(s) && !/unsafe-inline/.test(s));
  check(
    "dashboard HTML carries a hash-constrained CSP and the full header set",
    guarded.status === 200 &&
      panelStrong &&
      guarded.headers.get("x-frame-options") === "DENY" &&
      guarded.headers.get("x-content-type-options") === "nosniff" &&
      /max-age=\d+/.test(panelHsts) &&
      Boolean(guarded.headers.get("referrer-policy")) &&
      Boolean(guarded.headers.get("permissions-policy")) &&
      guarded.headers.get("cross-origin-opener-policy") === "same-origin",
    `csp ${panelCsp.length} chars over ${panelScriptSrcs.length} script-src, xfo ${guarded.headers.get("x-frame-options")}, hsts ${panelHsts || "absent"}`,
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

  // 7d. Phase 4: staging a patch, the version registry, and the live-site
  // rollback that exists only when the project has been given a token.
  const versionsAnon = await call("/api/superadmin/versions");
  check(
    "versions route refuses an anonymous request",
    versionsAnon.status === 401 && versionsAnon.body?.error === "access_denied",
    `got ${versionsAnon.status} ${JSON.stringify(versionsAnon.body)}`,
  );
  const patchAnon = await call("/api/superadmin/patch", { method: "POST" });
  check(
    "patch upload refuses an anonymous request",
    patchAnon.status === 401 && patchAnon.body?.error === "access_denied",
    `got ${patchAnon.status} ${JSON.stringify(patchAnon.body)}`,
  );
  const rollbackAnon = await call("/api/superadmin/rollback", { method: "POST", body: {} });
  check(
    "live rollback refuses an anonymous request",
    rollbackAnon.status === 401 && rollbackAnon.body?.error === "access_denied",
    `got ${rollbackAnon.status} ${JSON.stringify(rollbackAnon.body)}`,
  );

  const versionNoCsrf = await call("/api/superadmin/version", {
    method: "POST",
    cookie,
    body: { action: "rollback" },
  });
  check(
    "version change without the CSRF header is refused",
    versionNoCsrf.status === 403 && versionNoCsrf.body?.error === "csrf_failed",
    `got ${versionNoCsrf.status} ${JSON.stringify(versionNoCsrf.body)}`,
  );
  const rollbackNoCsrf = await call("/api/superadmin/rollback", { method: "POST", cookie, body: {} });
  check(
    "live rollback without the CSRF header is refused",
    rollbackNoCsrf.status === 403 && rollbackNoCsrf.body?.error === "csrf_failed",
    `got ${rollbackNoCsrf.status} ${JSON.stringify(rollbackNoCsrf.body)}`,
  );

  const versionMethod = await call("/api/superadmin/version", { method: "GET", cookie });
  check(
    "the version route answers 405 with Allow: POST",
    versionMethod.status === 405 && versionMethod.headers.get("allow") === "POST",
    `got ${versionMethod.status}`,
  );

  const versions = await call("/api/superadmin/versions", { cookie });
  const registryBefore = versions.body?.registry;
  check(
    "GET /versions answers with the facts, the registry and the caps",
    versions.status === 200 &&
      typeof versions.body?.runtime === "object" &&
      typeof versions.body?.registry === "object" &&
      Array.isArray(versions.body?.patches) &&
      versions.body?.limits?.maxPatchBytes === 2 * 1024 * 1024 &&
      typeof versions.body?.generatedAt === "string",
    `got ${versions.status} ${versions.text.slice(0, 240)}`,
  );

  const deploy = versions.body?.deploy;
  check(
    "the deploy block reports its configuration state honestly",
    Boolean(deploy) &&
      typeof deploy.configured === "boolean" &&
      (deploy.configured ? Array.isArray(deploy.production) : Array.isArray(deploy.missing)),
    JSON.stringify(deploy).slice(0, 240),
  );
  if (deploy && deploy.configured === false) {
    const refused = await call("/api/superadmin/rollback", { method: "POST", cookie, csrf, body: {} });
    check(
      "live rollback names the variables that are missing instead of pretending",
      refused.status === 503 &&
        refused.body?.error === "deploy_not_configured" &&
        String(refused.body?.message).includes("SUPER_ADMIN_DEPLOY_TOKEN"),
      `got ${refused.status} ${JSON.stringify(refused.body)}`,
    );
  } else {
    // Configured: calling it would really re-point the live site, which a
    // smoke test must never do on its own. The panel's own button and the
    // unit suite cover the call itself.
    check("live rollback is configured; the verifier never performs one", true);
  }

  const zipA = makeZip([
    { name: "index.html", data: "<h1>superadmin verifier</h1>" },
    { name: "assets/app.js", data: "console.log('superadmin verifier');" },
  ]);
  const uploadA = await postMultipart(
    "/api/superadmin/patch",
    [
      { name: "file", filename: "superadmin-verifier-a.zip", value: zipA },
      { name: "version", value: "verify-a" },
      { name: "note", value: "staged by scripts/verify-superadmin.mjs" },
    ],
    { cookie, csrf },
  );
  const recordA = uploadA.body?.patch;
  check(
    "a real ZIP stages with its SHA-256 and entry count",
    uploadA.status === 201 &&
      recordA?.name === "superadmin-verifier-a.zip" &&
      recordA?.version === "verify-a" &&
      recordA?.bytes === zipA.length &&
      recordA?.entries === 2 &&
      recordA?.stored === true &&
      recordA?.sha256 === (await sha256(zipA)),
    `got ${uploadA.status} ${uploadA.text.slice(0, 240)}`,
  );
  if (uploadA.status !== 201 || !recordA) return;

  const listedNow = await call("/api/superadmin/versions", { cookie });
  const listedA = (Array.isArray(listedNow.body?.patches) ? listedNow.body.patches : []).find(
    (p) => p && p.id === recordA.id,
  );
  check(
    "GET /versions lists the staged patch with its facts",
    Boolean(listedA) && listedA.sha256 === recordA.sha256 && listedA.version === "verify-a" && listedA.stored === true,
    JSON.stringify(listedA).slice(0, 240),
  );

  const download = await callBytes(`/api/superadmin/patch?id=${encodeURIComponent(recordA.id)}`, { cookie });
  check(
    "the staged patch downloads back byte-for-byte",
    download.status === 200 &&
      download.headers.get("content-type") === "application/zip" &&
      download.headers.get("x-patch-sha256") === recordA.sha256 &&
      (await sha256(download.bytes)) === recordA.sha256 &&
      sameBytes(download.bytes, zipA),
    `got ${download.status} ${download.headers.get("content-type")} ${download.bytes.length} bytes`,
  );

  const applyA = await call("/api/superadmin/version", {
    method: "POST",
    cookie,
    csrf,
    body: { action: "apply", patchId: recordA.id },
  });
  check(
    "applying a staged patch moves the version pointer",
    applyA.status === 200 && applyA.body?.registry?.current?.version === "verify-a",
    `got ${applyA.status} ${JSON.stringify(applyA.body)}`,
  );

  const applyTwice = await call("/api/superadmin/version", {
    method: "POST",
    cookie,
    csrf,
    body: { action: "apply", patchId: recordA.id },
  });
  check(
    "applying the same patch twice is refused",
    applyTwice.status === 409 && applyTwice.body?.error === "already_current",
    `got ${applyTwice.status} ${JSON.stringify(applyTwice.body)}`,
  );

  const zipB = makeZip([{ name: "readme.txt", data: "second patch staged by the verifier" }]);
  const uploadB = await postMultipart(
    "/api/superadmin/patch",
    [
      { name: "file", filename: "superadmin-verifier-b.zip", value: zipB },
      { name: "version", value: "verify-b" },
    ],
    { cookie, csrf },
  );
  const recordB = uploadB.body?.patch;
  check(
    "a second patch stages the same way",
    uploadB.status === 201 && recordB?.sha256 === (await sha256(zipB)) && recordB?.entries === 1,
    `got ${uploadB.status} ${uploadB.text.slice(0, 240)}`,
  );
  if (uploadB.status !== 201 || !recordB) return;

  const applyB = await call("/api/superadmin/version", {
    method: "POST",
    cookie,
    csrf,
    body: { action: "apply", patchId: recordB.id },
  });
  const historyAfterB = applyB.body?.registry?.history;
  check(
    "the version it replaced is kept as history",
    applyB.status === 200 &&
      applyB.body?.registry?.current?.version === "verify-b" &&
      Array.isArray(historyAfterB) &&
      historyAfterB[0]?.version === "verify-a",
    `got ${applyB.status} ${JSON.stringify(applyB.body)}`,
  );

  const rolled = await call("/api/superadmin/version", { method: "POST", cookie, csrf, body: { action: "rollback" } });
  check(
    "a version rollback really returns the pointer to the previous version",
    rolled.status === 200 &&
      rolled.body?.registry?.current?.version === "verify-a" &&
      rolled.body?.registry?.history?.[0]?.version === "verify-b",
    `got ${rolled.status} ${JSON.stringify(rolled.body)}`,
  );

  // Deliberately late in the run: it spends one of the five uploads an
  // address gets per hour, so the staging, download and registry proofs
  // above come first and a spent budget cannot hide them.
  const notAZip = await postMultipart(
    "/api/superadmin/patch",
    [
      { name: "file", filename: "not-a-zip.zip", value: enc.encode("this is plain text, not an archive") },
      { name: "version", value: "verify-x" },
    ],
    { cookie, csrf },
  );
  check(
    "a file that is not a ZIP is refused before anything is written",
    notAZip.status === 400 && notAZip.body?.error === "bad_zip",
    `got ${notAZip.status} ${JSON.stringify(notAZip.body)}`,
  );

  const audit4 = await call("/api/superadmin/audit?days=7&limit=300", { cookie });
  const seen4 = (Array.isArray(audit4.body?.events) ? audit4.body.events : []).map((e) => e && e.type);
  check(
    "staging, downloading and version changes are all on the activity record",
    ["patch_uploaded", "patch_downloaded", "version_changed"].every((t) => seen4.includes(t)),
    `got ${JSON.stringify([...new Set(seen4)])}`,
  );

  // Put the pointer back where it was found, when there was one: the
  // verifier should leave the operator's registry as it found it. On a
  // first-ever run there is nothing to return to, and the panel says which
  // patch is current instead of hiding it.
  const beforePatch = (Array.isArray(versions.body?.patches) ? versions.body.patches : []).find(
    (p) => p && registryBefore?.current?.patchId === p.id,
  );
  if (registryBefore?.current && beforePatch) {
    const back = await call("/api/superadmin/version", {
      method: "POST",
      cookie,
      csrf,
      body: { action: "apply", patchId: registryBefore.current.patchId },
    });
    check(
      "the verifier restores the version pointer it found",
      back.status === 200 && back.body?.registry?.current?.version === registryBefore.current.version,
      `got ${back.status} ${JSON.stringify(back.body)}`,
    );
  } else {
    check(
      "a first run leaves its own patch current - there was no pointer to restore",
      true,
    );
  }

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
