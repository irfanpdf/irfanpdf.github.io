# Super Admin — the final checklist, item by item

**Checked 2026-12-13** against `https://irfanpdf.pages.dev`, and against a
local server running the same source tree. Gates were run 2026-12-12; the
live checks below were run 2026-12-13. **The local panel was run again
2026-12-18** (§4b): still `71 passed, 0 failed`. Production was re-probed the
same day and is unchanged — six routes at `503`, `0` flipped to `401`.

Every row says which of three things it is, because they are not the same
claim:

- **Live** — measured against production today.
- **Local** — measured against `wrangler pages dev out` serving this source
  tree: the same code, a different machine.
- **Pending** — not yet measured against production. **Not a pass.**

Nothing in this document is a pass because it was expected to pass.

---

## The checklist

| # | Item | Status | Evidence |
|---|---|---|---|
| 1 | The main site works | **Live** | Every shipped route served: **22 / 22 passed, 0 failed** — 21 × `200` with a 2010-char strict CSP and `cf-ray`, `/superadmin/app` refusing `503`. Plus `check-live-headers.mjs` → **OVERALL: PASS**, and `crawl.js` → **OVERALL: PASS**, 347 links, 0 failed. |
| 2 | The separate Super Admin URL works | **Page live, panel pending** | `/superadmin/` → `200` live with the same strict CSP as the public pages. The sign-in form, first-time setup on an empty store, and every panel control were exercised in a browser against this build. **Pending:** sign-in → dashboard on production (needs KV). |
| 3 | No Admin Login on the main site | **Live** | Shipped `out/`: 22 HTML = 20 public + 2 superadmin; **0** occurrences of `superadmin` in the 20 public pages and no admin or sign-in link. `robots.txt` disallows `/superadmin/` and `/api/superadmin/`. 347 crawled links, 0 failed. |
| 4 | Unauthorized users are blocked | **Live + Local** | Live today: `challenge`, `health`, `versions`, `overview`, `audit`, `setup` and `/superadmin/app/` all refuse (`503` / `403`), each with `cf-ray` — nothing is readable while the store is unbound. Local, after provisioning: the same routes answer `401` with no session (part of the 71-check verifier). |
| 5 | Backup create, download, restore | **Local** | Browser: Download backup → `GET backup` returned a 15,347-byte file; **Restore → `POST restore` `200`** — "Restore applied. Account record replaced from the file / 3 day(s), 81 event(s) rewritten". Restore needs a fresh current-password proof + CSRF, writes the account first, never deletes. **Pending:** the same two calls on production. |
| 6 | ZIP patch upload works | **Local** | Browser: stage a patch, download it back byte-identical, and **one row per file name** — restaging `superadmin-verifier-a.zip` took the registry 9 → 7 rows ("replaced 3 earlier uploads of the same name") with the `verify-a` **current** row surviving; `superadmin-verifier-b.zip` 7 → 4. Caps: 2 MB, ~2000 entries, 5 uploads/hour/address. **Pending:** production. |
| 7 | Version update + failed-update rollback | **Local** | Browser: **Make current** and **Roll back to …** both moved the registry pointer; the verifier changes the version 5× per run and restores the pointer it found. `tests/functions/versions.test.ts` — 67 tests. Live rollback of the deployed site is **registry-only by design** until a deploy token is set: without it the card lists the names and shows **no button**, rather than a button that does nothing. App-side update rollback: `test_update` 173 + `test_apply_update` 122 checks. |
| 8 | Activity logs | **Local** | Browser: **Refresh** → `GET audit`, with entries for sign-in, sign-out, password change, backup, restore, patch stage and version change. Append-only by construction: GET-only API, one KV key per UTC day, 40-day TTL, corrupt buckets preserved to `:corrupt`, `recordAudit()` never throws — there is no write endpoint a normal user could reach. **Pending:** production. |
| 9 | Security checks | **Live + Local** | Gates on the pushed tree: `typecheck` 0 · `build` 0 (22 HTML, 22 CSP hashes, 64 header rules, longest line 1544 / 2000) · `test:functions` **67/67** · `test:assistant` **206/206** · `crawl` **347 / 0** · `verify-superadmin.mjs` **71 passed, 0 failed** · `check-live-headers.mjs` **OVERALL: PASS** · live route sweep **22/22**. `/_headers` is not served (404); every Function-built response carries `no-store, nosniff, no-referrer, X-Robots-Tag`. |
| 10 | Existing data and features intact | **Live + app gate** | App gate re-run 2026-12-12: **53 / 53 suites — 45 PASS, 8 not applicable, 0 failed, 1932 checks executed**, row-for-row identical to the run in `TEST-REPORT.md` §9, with no application code changed between them (recorded as §10; evidence `TEST-REPORT-2026-12-12-SUMMARY.txt`). Website: 22 HTML before and after, no public page, link or feature removed; the 2,432 `index.json` entries and the OCR fixtures were left untouched by decision. |

---

## Detail behind the rows that matter

### 1. Every route on production, fetched today

```
22 shipped HTML files -> 22 routes -> 22 passed, 0 failed
  21 routes   200   CSP 2010 chars   cf-ray present
  1 route     503   /superadmin/app  (refuses without a session)
  non-canonical forms (e.g. /compare) answer 308 -> /compare/, then 200
```

The header gate (`node scripts/check-live-headers.mjs
https://irfanpdf.pages.dev`) then checks each of `/`, `/download/`, `/docs/`,
`/features/`, `/security/`, `/docs/faq/`, `/superadmin/` and an unknown route
for status, strict CSP tier, `nosniff`, `DENY`,
`strict-origin-when-cross-origin`, `frame-ancestors 'none'`,
`object-src 'none'`, `/_headers` not being served, and `/superadmin/app/`
being refused without a cacheable or sniffable response:

```
OVERALL: PASS — every required header present on every route checked
```

### 4. What "blocked" means before and after provisioning

Today the admin routes fail closed with `503` because KV is not bound yet:

```
503  /api/superadmin/auth/challenge   {"error":"store_not_configured",…}   cf-ray present
503  /api/superadmin/health           {"error":"server_misconfigured",…}   cf-ray present
503  /api/superadmin/versions         {"error":"server_misconfigured",…}   cf-ray present
503  /api/superadmin/overview         {"error":"server_misconfigured",…}   cf-ray present
503  /api/superadmin/audit            {"error":"server_misconfigured",…}   cf-ray present
503  /superadmin/app/                 {"error":"server_misconfigured",…}   cf-ray present
403  /api/superadmin/auth/setup       (wrong/absent token)                cf-ray present
```

That is a stricter answer than `401`: with no store there is nothing to
authenticate against, so nothing is disclosed. Once the store is bound the
same routes answer `401` for a caller with no session — measured locally by
the 71-check verifier, which ends with `71 passed, 0 failed`.

Enforcement is server-side, not in the browser: every admin route calls
`requireAuth`, RBAC is checked in the Function, sessions are HMAC-signed
`__Host-` cookies whose epoch is bumped by sign-out *and* by a password
change, the CSRF token comes from `GET session`, and rate limits are counted
per account and per address.

### 4b. Local run 2026-12-18 — same source, with a store bound

Production above is still `503`: re-probed 2026-12-18, six routes, **0**
flipped to `401`, `NO FLIP`. To separate "the panel is broken" from "the
project is not provisioned", the same `out\` build was served locally with a
store actually bound to it:

```
wrangler 4.176.0   pages dev out --port 8790 --kv ADMIN_STORE
                   --binding SUPER_ADMIN_SESSION_SECRET=… --binding SUPER_ADMIN_SETUP_TOKEN=…
bindings          ADMIN_STORE (KV, local) + both secrets present
/superadmin/      200   22,471 B   CSP 2010 chars   (production serves 2010 too)
/superadmin/app/  200   after sign-in
api               session 401 -> 200 after login · challenge 200 · login POST 200
                  overview 200 · audit 200 · health 200 · versions 200
                  0 failures against 127.0.0.1
verify-superadmin.mjs
                  71 passed, 0 failed, exit 0
panel health      7 / 8 checks, 1 attention, 0 failed
                  attention = SUPER_ADMIN_SETUP_TOKEN still set, which is
                  expected: setup is already closed (409), so the variable
                  can be deleted
audit log         13 events — setup, login failure, login success x2, logout,
                  restore applied, patch uploaded x2, patch downloaded,
                  version changed x3, access denied
```

Read as: **the code is correct and complete; only the binding is missing.**
Two `503`s appeared in that browser session, and the network log attributes
both to `https://irfanpdf.pages.dev` — captured in the tab before it
navigated to `127.0.0.1:8790`. Every localhost call succeeded.

Local secrets were generated for this run and are not credentials for
anything: a fixed, obviously-local session secret and setup token, on
`127.0.0.1` only.

### 10. The app gate, and why it still says what §9 said

```
suites    53  —  45 PASS, 8 recorded not applicable, 0 FAIL
checks    2017 declared, 1932 executed, all passed
result    OVERALL: PASS, exit 0
```

The 53 rows of `TEST-REPORT.md` §9 were compared with this run
programmatically: **0 rows differ** in status or tally. Between the two runs
`git diff --name-only` lists nine files — seven documents and two test files
— and no `server/`, `web/`, `installer/` or `config.py` file.

**Run again 2026-12-15, after the data-isolation fixes:** same 53 suites =
45 PASS, 8 not applicable, 0 failed, exit 0 — with **2,021 declared, 1,936
executed**. The four added checks are all from that work: three in
`test_data_isolation` (the installer policy checks, including the one that
stops the installer build's own probe from deleting the build machine's
library) and one in `test_package` (no document travels in the package).
The block above is left as the record of the run it describes.

**Run again 2026-12-17**, after the three packages were rebuilt: the same 53
suites = 45 PASS, 8 not applicable, 0 failed, `OVERALL: PASS`, exit 0, and the
same **2,021 declared, 1,936 executed**. No test and no application file
changed between the two runs — only documents, including the changelog that
ships inside the packages, which is what forced the rebuild.

---

## How production compares with the tested build

Cloudflare builds production from the same commit this tree is at, so it is
the same source. It is **not** byte-identical to a build made on this Windows
machine, and this document does not claim it is. Measured 2026-12-13, live
`/` against `out/index.html`:

- The HTML differs at exactly **2 of 825 tag positions**: the stylesheet
  `<link>` (a different content-hashed filename) and the RSC payload that
  quotes that filename.
- **All 8 JavaScript chunk paths are identical**, so those bytes are too.
- The stylesheet is the same **56,007 bytes** in both, and **every character
  except digits is identical** (masking all numbers makes the two files
  equal). The differences are Tailwind's computed `lab()` colour coordinates
  rounding differently on Cloudflare's Linux builder than on this Windows
  machine — the largest relative difference is 2.5 × 10⁻⁵.
- Because the CSS bytes differ, its content hash differs, its filename
  differs, and every page's RSC payload quotes that filename. **That is why
  20 of the 22 CSP hashes differ between the two builds**; the two that match
  are the Next.js bootstrap scripts, which carry no build-specific value.
- The RSC payload also carries this build's build id, which is new on every
  build by design.

So: same source, same JavaScript, same markup, same header rules — a
different build id, a different CSS filename, and CSS numbers rounded at the
fifth decimal. The header gate is run against production rather than against
the local file, precisely because the two are not the same bytes.

---

## Still pending — the honest list

1. **Provisioning** in the Cloudflare dashboard (project `irfanpdf`): KV
   namespace bound as `ADMIN_STORE`, `SUPER_ADMIN_SESSION_SECRET` (Encrypt,
   ≥ 32 chars), `SUPER_ADMIN_SETUP_TOKEN` (Encrypt, ≥ 16 chars). The `503`
   answers above are the site telling you so.
2. **The flip check** once provisioned: the admin routes must change from
   `503 store_not_configured` / `503 server_misconfigured` to `401`, still
   with `cf-ray`.
3. **Your own run of the verifier** against production:
   `set SA_PASSWORD=<password>` then
   `node scripts/verify-superadmin.mjs https://irfanpdf.pages.dev`,
   expecting **71 passed, 0 failed**. One run per isolate lifetime: it spends
   3 of the 5 uploads/hour, and one real restore signs out other sessions.
4. **First-time setup in your own browser**, then delete
   `SUPER_ADMIN_SETUP_TOKEN`.
5. **`_routes.json` in the production deployment's file list** — it is
   generated at deploy time and is deliberately absent from the repository
   and from `out/`, so the dashboard's deployment file list is the only place
   to see it.
6. **Optional**, for the live-rollback button: `SUPER_ADMIN_DEPLOY_TOKEN`,
   `SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID`, `SUPER_ADMIN_PAGES_PROJECT`. Without
   them the card shows the three names and no button — by design.

---

## Reproducing the checks in this document

```
# against production
node scripts/check-live-headers.mjs https://irfanpdf.pages.dev
node crawl.js                       # needs PORT=8123 node scripts/serve-headers.mjs

# against a local server running this tree
npm run typecheck
$env:NEXT_PUBLIC_SITE_URL = "https://irfanpdf.pages.dev"; npm run build
npm run test:functions              # 67
npm run test:assistant              # 206
npx wrangler@latest pages dev out --port 8790 --kv ADMIN_STORE \
  --binding SUPER_ADMIN_SESSION_SECRET=… --binding SUPER_ADMIN_SETUP_TOKEN=…
node scripts/verify-superadmin.mjs  # 71

# the desktop application's own gate
cd ..\Main_Application
python tests/run_regression.py      # 53 suites, 2021 checks (1936 executed), OVERALL: PASS
```

The desktop gate's record lives in `Main_Application\TEST-REPORT.md` §9 and
§10 with its committed summary block; the website's own records are in
`SUPER-ADMIN-DEPLOYMENT.md` and `PHASE2-RECORDS.md`.
