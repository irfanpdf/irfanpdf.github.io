# Super Admin — deployment & verification (phases 1–4)

Status: implemented, unit-tested, verified end-to-end against the real Cloudflare
Pages runtime locally, and **deployed to production on 2026-12-10** — the
public site is unaffected, and every admin route currently answers
`503 store_not_configured` / `503 server_misconfigured` (failing closed) until
the three provisioning steps in section 2 are done in the Cloudflare dashboard.

Last checked: 2026-12-13 — every shipped route fetched from production
(22 / 22, each admin route still refusing with a `cf-ray`), and
`scripts/check-live-headers.mjs` reporting `OVERALL: PASS`. The final
checklist, item by item with its evidence and its pending items, is in
`SUPER-ADMIN-CHECKLIST.md`.

---

## 1. What the panel delivers (phases 1 to 4)

| Requirement | Where it lives |
| --- | --- |
| Dedicated URL, no link anywhere on the public site | `src/app/superadmin/` (sign-in) and `src/app/superadmin/app/` (panel); verified below |
| Backend auth on every admin route, denied to everyone else | `functions/superadmin/app/[[path]].ts` gates the exported HTML; `functions/lib/admin.ts::requireAuth` gates every API handler |
| No public registration | setup runs once, only with the `SUPER_ADMIN_SETUP_TOKEN` secret, and is refused with `409 already_setup` afterwards |
| No mandatory email anywhere | the account record has no address field; there is no mail-sending code in this repository |
| Secure hashing | split PBKDF2-HMAC-SHA-256: 600,000 iterations in the browser, a further 6,000 server-side (`functions/lib/crypto.ts` explains why it is split) |
| Sessions | stateless HMAC-signed `__Host-ipdf_sa` cookie, `HttpOnly; Secure; SameSite=Strict`, with an epoch that sign-out and password changes both bump |
| Rate limiting | 30 sign-ins / 10 min per address and 8 failures / 10 min per account |
| RBAC enforced server-side | role is read from the session inside `requireAuth`, never from the page |
| Professional dashboard | `src/app/superadmin/app/shell.tsx` plus `activity-panel.tsx` and `health-panel.tsx`; every figure is fetched from the API, none is pre-filled |
| Activity log, non-editable | `functions/lib/audit.ts` writes it from the endpoints that cause events; `functions/api/superadmin/audit.ts` is GET-only and answers `405` to every other method, so the capability to edit does not exist |
| Health checks, never a fake PASS | `functions/api/superadmin/health.ts` measures a real KV read (latency in ms), reads the environment for presence and length, and reports this isolate's counters; a check that fails says `fail` |
| Overview figures | `functions/api/superadmin/overview.ts` — account stamps, password generation, session epoch, activity counts, last sign-in and last refused sign-in |
| Backup create/download | `GET /api/superadmin/backup` — session-gated, `GET` only, `Cache-Control: no-store`, served as a dated attachment, rate-limited to 10 downloads/hour/address, recorded as `backup_created` |
| Backup contents | one JSON file holding the account record (including the server-wrapped verifier) and the activity log; the site's own files are not copied, because the repository already holds them |
| Restore | `POST /api/superadmin/restore` — session + CSRF + current-password proof, the file validated field by field before any write, bounded sizes, `restore_applied` recorded, every earlier session retired |
| Restore safety | never calls `delete`, so a file cannot erase log days it does not mention; refuses a record whose verifier would make the password unusable; reports days that failed to write instead of hiding them |
| Backup panel UI | `src/app/superadmin/app/backup-panel.tsx` — a real download (blob saved from the actual response), a real file picker with a parsed preview, and a restore that reports the server's own counts |
| Version facts | `GET /api/superadmin/versions` — the commit/branch/URL Cloudflare injected into this deployment, the site's own version read from `src/data/site.ts`, the registry, every staged patch and the documented caps; absent runtime values are reported as `null`, never guessed |
| Patch staging | `POST /api/superadmin/patch` — multipart upload, the file walked as a real ZIP (local header, end-of-central-directory record and every central-directory entry; nothing is ever decompressed), SHA-256 over the exact bytes stored, entry count, rate-limited to 5 uploads/hour/address, recorded as `patch_uploaded`; **one row per file name** — re-staging a name replaces the earlier row and releases its bytes, except the row the registry points at, which an upload never rewrites (the response says how many it replaced) |
| Patch retrieval | `GET /api/superadmin/patch?id=` — the bytes re-hashed before they are served and compared against the recorded SHA-256; a mismatch answers `500 patch_corrupt` instead of handing the file out, and the response is an attachment with `X-Patch-SHA256` |
| Version registry | `POST /api/superadmin/version` — `apply` points the registry at a staged patch (the label always comes from the stored record, never from the request) and `rollback` moves it back; both directions are real writes and both are recorded as `version_changed` |
| Live-site rollback | `POST /api/superadmin/rollback` — Cloudflare Pages `POST …/deployments/{id}/rollback`, target chosen server-side from the project's own successful production deployments; **absent its three variables it answers `503 deploy_not_configured` naming them, and the panel shows that text instead of a button** |
| Versions panel UI | `src/app/superadmin/app/versions-panel.tsx` — stage, download, make current, roll back the registry, and a live-rollback card that renders either the real deployment list or an honest "not configured" notice; every control is wired to the endpoint above |

### Verification evidence

Three independent layers, all currently green:

```
npm run typecheck      -> 0 errors
npm run test:functions -> 67 passed, 0 failed
node scripts/verify-superadmin.mjs <baseUrl> -> 71 passed, 0 failed
```

`scripts/verify-superadmin.mjs` runs against the **real Pages runtime** (it was
run against `wrangler pages dev`, which executes the same Functions bundle
Cloudflare will run) and asserts the denial paths, not just the happy path:

- `/superadmin/app/`, `/superadmin/app`, `/superadmin/app/index.html` and
  `/superadmin/app/index.txt` all answer `401 access_denied` to an anonymous
  caller — so naming the exported file directly does not slip past the guard;
- the refusal body contains no store name, no stack frame, no `undefined`;
- auth responses carry `Cache-Control: no-store`;
- a wrong password is the same generic `401 invalid_credentials` as a malformed
  proof, and sets no cookie;
- a write without the `X-CSRF-Token` header is refused even with a live session;
- a repeat setup attempt is refused once the account exists;
- sign-out bumps the session epoch, so the cookie that was just used is
  refused with `401 session_revoked` on the very next request;
- `/api/superadmin/health`, `/overview` and `/audit` all answer `401
  access_denied` to an anonymous caller;
- health reports **measured** checks (a store read timed in milliseconds, the
  secret's length without its value) and every check carries a real status —
  `ok`, `attention` or `fail`, never a pre-filled PASS;
- the activity log answers `readOnly: true` with the sign-in actually in it,
  refuses `POST` with `405 method_not_allowed` and an `Allow: GET` header,
  and rejects an unknown event type with `400`;
- phase 3: `/api/superadmin/backup` and `/api/superadmin/restore` both answer
  `401 access_denied` to an anonymous caller, the export route answers `405`
  to `POST` with `Allow: GET`, a download arrives as a dated attachment with
  `Cache-Control: no-store` and this build's format/version header, a restore
  without the CSRF header is refused with `403`, a restore with a wrong
  password is refused with `401` (which also proves the file passed
  validation first, because a foreign file answers `400 bad_backup`), and a
  valid file really applies: the response re-issues the session, the cookie
  that performed the restore is dead on the next request, the re-issued one
  works, and `restore_applied` is on the activity record with no password and
  no key material anywhere in the log.
- phase 4: `/api/superadmin/versions`, `/patch` and `/rollback` all answer
  `401 access_denied` to an anonymous caller; `POST /version` and
  `POST /rollback` answer `403 csrf_failed` without the CSRF header even with
  a live session; `GET /version` answers `405` with `Allow: POST`;
  `GET /versions` answers with the runtime facts, the registry, the patch rows
  and the caps; a **real ZIP built by the script** is staged (SHA-256 matching
  the file byte for byte, entry count, `stored: true`), listed by
  `GET /versions`, and downloaded back with the same SHA-256 and the same
  bytes; a file that is not a ZIP answers `400 bad_zip` before anything is
  written; applying a patch moves the pointer, applying it twice answers `409
  already_current`; a second patch keeps the first as history and a rollback
  really returns the pointer to it; and — with no deploy variables — the
  live-rollback endpoint answers `503 deploy_not_configured` naming
  `SUPER_ADMIN_DEPLOY_TOKEN` before it spends any of its rate-limit budget.
  When the variables *are* present the verifier deliberately does **not**
  call it, because performing a real rollback of the live site is not
  something a smoke test may do on its own.
- the panel document itself: `/superadmin/app/` is handed out by a Pages
  Function through the asset binding, so the verifier reads its headers and
  requires the hash-constrained CSP (every `script-src` has a `sha256-` and
  none has `unsafe-inline`), `X-Frame-Options: DENY`, `nosniff`, HSTS,
  Referrer-Policy, Permissions-Policy and COOP — the `_headers` policy, not
  the JSON headers the API uses. Measured 2026-12-12; the result also
  corrects `PHASE2-RECORDS.md` §9.6.

The verifier performs **one real restore** — it writes the file it just
downloaded back into the store (same content, so nothing is lost). That moves
the session epoch, so every other session is signed out at that moment and the
script continues on the session the restore re-issued.

It also stages **two small patches** (a ZIP it builds itself, ~1 KB) and
moves the version registry's pointer through apply → apply → rollback,
putting the pointer back where it found it when there was one to return to.
On a first-ever run there is nothing to return to, so the verifier's own
patch stays current until an operator applies a real one; the activity log
records every step it took. Those uploads spend 3 of the 5 an address gets
per hour, so a second run in the same isolate is fine but a third is not —
wait for the window (or redeploy) rather than weakening the limit.

Also green: `node crawl.js` (347 assets, 0 failed, no broken links) and
`npm run test:assistant` (206 passed).

### Every control in the panel, exercised by hand

Measured 2026-12-12 in a real browser against `wrangler pages dev` (the same
Functions bundle Cloudflare runs), with `fetch` instrumented so each click had
to produce a request, and the console watched for errors: **0 errors**.

| Control | What actually happened |
| --- | --- |
| Sign in / Sign out | `challenge` → `login` → `session`; the wrong password answers with "The password is incorrect." and stays on the form; sign-out lands back on the sign-in form and the old cookie is refused |
| Refresh (activity) | `GET /api/superadmin/audit?days=…` |
| Re-run checks (health) | `GET /api/superadmin/health` |
| Download backup | `GET /api/superadmin/backup` → the dated JSON file lands in the browser, 15 KB |
| Restore this file | `POST /api/superadmin/restore` → "3 day(s), 81 event(s) rewritten", the file's export time shown, and "this tab continues with a fresh one" — the other session is retired |
| Change password | `POST /api/superadmin/auth/password` → the old password is then refused at sign-in, the new one signs in; rotated back afterwards so the documented local default still holds |
| Stage patch | `POST /api/superadmin/patch` → notice names the SHA-256 and, when the name existed, "replaced 3 earlier uploads of the same name" |
| Download (a staged patch) | `GET /api/superadmin/patch?id=…` → the ZIP lands byte-for-byte |
| Make current / Roll back to … | `POST /api/superadmin/version` (apply, then rollback) → "verify-b is now the current version in the registry." / "The registry went back to the previous version." |
| 7 nav links | each `#…` resolves to a real section id in the document |
| Disabled by design | the three downloads whose bytes were released by the byte cap, and "Current version" — refused, not faked |
| Live-rollback card | no button at all while its three variables are absent, and the card names them |

---

## 2. What must be provisioned (Cloudflare dashboard)

The panel needs one KV namespace and two environment variables. Nothing else,
and no paid service.

### 2.1 KV namespace — required

Storage & KV → Create namespace → name it anything recognizable (for example
`superadmin-store`) → copy the **Namespace ID**.

Then Workers & Pages → your project → **Settings → Functions → KV namespace
bindings** → add:

| Binding variable | Namespace |
| --- | --- |
| `ADMIN_STORE` | the namespace created above |

The binding name must be exactly `ADMIN_STORE`. Without it every admin endpoint
answers `503 store_not_configured` with instructions — the code fails closed,
it does not fall back to an unauthenticated state.

### 2.2 `SUPER_ADMIN_SESSION_SECRET` — required

Settings → Environment variables → Add:

| Field | Value |
| --- | --- |
| Name | `SUPER_ADMIN_SESSION_SECRET` |
| Value | a random string of **at least 32 characters** |
| Type | **Encrypt** (secret) |
| Environment | Production (and Preview if you use preview deployments) |

Generate it on your own machine, for example:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Changing this value invalidates every existing session at once.

### 2.3 `SUPER_ADMIN_SETUP_TOKEN` — required once

| Field | Value |
| --- | --- |
| Name | `SUPER_ADMIN_SETUP_TOKEN` |
| Value | a random string of **at least 16 characters** |
| Type | **Encrypt** (secret) |
| Environment | Production |

This is what stops the first visitor to a fresh deployment from claiming the
panel. It is needed **only to run first-time setup**; after the account exists,
the endpoint answers `409 already_setup` regardless of the token, so you can
delete the variable afterwards if you prefer.

### 2.4 Optional

| Name | Default | Meaning |
| --- | --- | --- |
| `SUPER_ADMIN_SESSION_TTL` | 43200 (12 h) | session lifetime in seconds |
| `SUPER_ADMIN_SERVER_ITERATIONS` | 6000 | server-side PBKDF2 iterations, clamped to 1000–30000 |

### 2.5 Optional — live-site rollback only (phase 4)

These three make the "Roll back the live site" card offer a real button
instead of an explanatory notice. All three are required or none is usable;
the panel and the endpoint report the missing **names** (never their values).

| Name | Value | Type |
| --- | --- | --- |
| `SUPER_ADMIN_DEPLOY_TOKEN` | a Cloudflare API token with **Pages Write scoped to this project only** (≥ 20 characters) | Encrypt |
| `SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID` | the 32-hex account id | Text (not secret) |
| `SUPER_ADMIN_PAGES_PROJECT` | the project name, e.g. `irfanpdf` | Text (not secret) |

Create the token at My Profile → API Tokens → Create Token → use the
"Edit Cloudflare Workers" template and narrow Account/Resources to this
Pages project. A token scoped wider than this project is refused by this
panel's own configuration check, not by luck.

Without them: the card renders the three missing names and **no button**, and
`POST /api/superadmin/rollback` answers `503 deploy_not_configured`. Nothing
is faked, and nothing else in the panel depends on them.

---

## 3. Deploy

Push to `main`. Cloudflare Pages rebuilds from Git, detects the new
`functions/` directory, and republishes. There is no second Cloudflare project
and no DNS change — this is the same project as the public site.

Pages auto-generates `_routes.json` for a project with a `functions/`
directory, which keeps static page views out of the Functions request quota.
Cloudflare generates it **during the deploy**, so it is absent from this
repository and from `out/` by design — there is nothing in `next build` that
could produce it, and looking for it locally is a dead end (measured
2026-12-12: not in `git ls-files`, not in `out/`). **Check it in the
deployment's file list** (Workers & Pages → your project → the deployment),
not on disk: if it is missing there, every page view would consume the
100,000/day free Functions allowance instead of only the admin calls. The
admin routes themselves are already proven to reach the Function — an
anonymous `GET /superadmin/app/` and every `GET /api/superadmin/*` answer
with a Function-built `503` plus a `cf-ray`.

---

## 4. Verify the deployment

The verifier signs in for real, so it needs the panel password. **Run it in
your own terminal and type the password there** — it is read from the
environment and never shared with anyone:

```
set SA_PASSWORD=<the password you chose during setup>
node scripts/verify-superadmin.mjs https://irfanpdf.pages.dev
```

Expected: `71 passed, 0 failed`. It exits non-zero on any failure.

The script performs one real backup download, one real restore and two real
patch uploads against the environment you point it at (writing back the file
it just read, and staging ~1 KB ZIPs), so expect new entries in the activity
log — `backup_created`, `restore_applied`, `patch_uploaded`,
`patch_downloaded`, `version_changed` — and every other session to be signed
out when it reaches the restore step. Patch uploads are limited to 5 per hour
per address, so allow one run per isolate lifetime.

`SUPER_ADMIN_SETUP_TOKEN` is only needed if setup has **not** run yet on that
environment; afterwards the token checks are skipped and the script instead
proves a repeat setup attempt is refused.

Then confirm by hand:

1. In a private window with no cookie, `https://irfanpdf.pages.dev/superadmin/`
   shows the sign-in form. (Before provisioning it shows the server's own
   "not configured" message with a Retry button instead — never a form that
   cannot work.)
2. `https://irfanpdf.pages.dev/superadmin/app/` returns **401**, not the panel.
3. No page of the public site contains a link to `/superadmin/`.
4. `https://irfanpdf.pages.dev/robots.txt` disallows both admin prefixes.

---

## 5. Known limitations, stated honestly

- **Rate-limit counters are per isolate.** They live in memory, so they reset
  when Cloudflare recycles an isolate. This bounds guessing in practice but is
  not a global lockout. They were deliberately left in memory in phase 2 even
  though the audit log is now durable: KV's free tier allows only 1,000
  writes/day, and writing a counter update on every failed attempt would hand
  an attacker a free way to exhaust that quota — which is the same reason the
  log itself coalesces (next point).
- **The activity log coalesces noisy events.** Failed sign-ins, refused
  access and rate-limit trips are written at most once per five minutes per
  type; identical events inside that window wait in the isolate's memory and
  appear on the next entry as `+N coalesced`. Worst case for a failure flood
  is therefore ~288 writes/day for that type instead of one per request. The
  trade-off: if Cloudflare recycles the isolate mid-window, the pending count
  is lost and the log under-reports by that amount. Each day also stops
  growing at 400 events and reports `dropped` rather than pretending the day
  was quiet. Buckets carry a 40-day TTL, so retention costs no delete writes.
- **Audit writes can still fail.** `recordAudit()` never throws — a sign-in
  must not be blocked because the log could not be written — so failures are
  counted and surfaced by `GET /api/superadmin/health` as `auditFailures`.
  Silence in the log is therefore visible, not assumed.
- **Fail open / closed.** If the daily Pages Functions allowance is exhausted,
  Cloudflare serves the static assets instead of running the Function. The
  dashboard HTML would then be reachable without a session, but it contains no
  data — every figure it shows is fetched from `/api/superadmin/*`, which is
  equally unavailable at that moment. The page therefore renders
  "Checking access…" and nothing else. Settings → Runtime → **Fail closed**
  removes even that, at the cost of taking the whole public site down when the
  allowance runs out.
- **No email is used or required**, by design.
- **The backup file is credential-shaped, by design.** It contains the
  account record, including the server-wrapped verifier and the server salt,
  which is exactly what makes it a backup of the credential — and it means
  anyone holding the file can test password guesses offline against it. Store
  it like the password itself: privately, and deleted when no longer needed.
  The download response is `Cache-Control: no-store` for that reason.
- **A restore rolls the activity log back to the export point.** Days the file
  carries are replaced wholesale, so entries written after the export are gone
  from the log — that is what restoring a snapshot means. Days the file does
  not mention are never touched (the endpoint holds no `delete` at all), and
  the restore itself is recorded *after* the file is applied, so
  `restore_applied` survives its own rollback.
- **Backup and restore are bounded to stay inside the 10 ms CPU budget.** A
  file carries at most 3,000 events across at most 40 days (measured: 40 days
  at the log's own 400-event cap is ~2.4 MB and costs ~9 ms just to
  stringify), and a restore body is capped at 512 KB. When the export runs out
  of event budget it says `truncated: true` and keeps the older days in KV
  rather than dropping them silently.
- **A restore is not atomic.** KV has no transactions: the account record is
  written first, then each day, and any day that fails to write is counted and
  returned as `writeFailures` instead of being hidden behind a success
  message. The account goes first because a half-restored log is recoverable
  and a half-restored credential is not.
- **Restoring requires the current password, not just a session.** The file
  can replace the verifier, so a stolen session alone cannot mint a new
  password; the attempt draws on the same eight-failures-per-ten-minutes
  budget as sign-in.
- **A staged patch is not applied to the site.** A Pages Function cannot
  rewrite deployed files: this panel parses the ZIP, hashes it, stores the
  bytes, lists them and serves them back. Publishing is still a push to git.
  The version registry is therefore a *record* of which staged patch is
  current — useful, honest, and explicitly not a deploy step.
- **Patch caps are measured, not guessed.** 2 MB per patch and 2,000 entries
  inside it, because on the free plan a request gets 10 ms of CPU and a 2 MB
  body already costs ~6.6 ms of that (multipart parse ~3 ms/MB, SHA-256
  ~2.6 ms/MB, base64 encode ~0.5 ms/MB, central-directory walk ~0.5 ms —
  measured on the build machine); 4 MB would be ~13 ms and the request would
  be killed. Anything larger is refused with the reason, and the reason
  names the cap rather than saying "invalid file".
- **Only the newest 6 patches keep their bytes** (KV's free tier allows
  1,000 writes/day; an upload costs at most three and is limited to 5 per
  hour per address, so the worst case is ~360 writes/day). An older patch's
  bytes are deleted but its metadata row stays, marked `stored: false`, and
  the panel says "released — metadata only" instead of offering a download
  that would 404.
- **A download re-checks the checksum first.** If the stored bytes no longer
  hash to the recorded SHA-256 the response is `500 patch_corrupt` and
  nothing is sent — a damaged value is reported, not served.
- **Staged patches are stored as base64 text in KV.** Treat them as
  sensitive as the repository content they would carry: the store is the
  same one that holds the account record, and access to it still requires a
  live session for every read.
- **Live-site rollback is optional and cannot be tested end-to-end here.**
  Without `SUPER_ADMIN_DEPLOY_TOKEN`, `SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID` and
  `SUPER_ADMIN_PAGES_PROJECT` the card shows those three names and no button,
  and the endpoint answers `503 deploy_not_configured`. With them, the target
  is chosen server-side from the project's own successful production
  deployments — an id the client supplies must already appear in that list,
  and the deployment that is already live is refused with `409` — then
  `POST …/deployments/{id}/rollback` re-points production at that
  deployment's already-built artifact. The repository is untouched and the
  next push to `main` deploys on top of it. Cloudflare creates a new
  deployment for the rolled-back state, so history keeps both. Limit: 3
  rollbacks per 15 minutes per address; success and refusal are both
  recorded (`deployment_rolled_back` / `deployment_rollback_failed`) and the
  token value never appears in a response or a log entry. The verifier
  deliberately never calls this endpoint when it is configured — actually
  rolling back the live site is not something a smoke test may do on its
  own — so the request shape and both outcomes are covered in
  `tests/functions/versions.test.ts` against a stubbed fetch instead.
- **Version labels are typed by the operator.** The panel does not check a
  label against the site's own version; that figure is read separately from
  `src/data/site.ts` and shown beside the registry so a mismatch is visible
  rather than smoothed over.
