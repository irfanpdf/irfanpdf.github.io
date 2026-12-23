# Super Admin — production results (2026-12-23)

This records what was actually provisioned and measured on the live project
`irfanpdf` (Cloudflare Pages, `https://irfanpdf.pages.dev`). Every number below
comes from a command run against production on that date. No secret values appear
in this file.

## Provisioning

| Step | Method | Result |
| --- | --- | --- |
| KV namespace `ADMIN_STORE` | `wrangler kv namespace create` | namespace id recorded outside the repo |
| KV binding on the project (production) | Cloudflare API `PATCH /pages/projects/irfanpdf` → `deployment_configs.production.kv_namespaces` | `ADMIN_STORE` bound, production only |
| `SUPER_ADMIN_SESSION_SECRET` | `wrangler pages secret put` (Encrypt, ≥32 chars) | uploaded to production |
| `SUPER_ADMIN_SETUP_TOKEN` | `wrangler pages secret put` (Encrypt, ≥16 chars) | uploaded, used once, then **deleted** after first-time setup |
| Redeploy carrying the new env config | `wrangler pages deploy out --branch main` | env config applies to new deployments; the pre-provision deployment was replaced |
| First-time setup | `scripts/verify-superadmin.mjs` | account created; password verified by a real sign-in |
| Setup token removal | `wrangler pages secret delete SUPER_ADMIN_SETUP_TOKEN` | only `SUPER_ADMIN_SESSION_SECRET` remains on the project |

The production password and the secret values live only in a local-only file
outside the repository. They were never printed, never committed, and never
placed in a `.dev.vars` file inside the repo.

## Verification (live, unauthenticated where stated)

**Flip-check** (`scripts`-independent six-endpoint probe):

- `not provisioned (503): 0`
- `auth-gated (401/403): 5`
- `GET /api/superadmin/auth/challenge` → `200` — correct: the route *issues* the login challenge
- `GET` health / versions / overview / audit and `/superadmin/app/` → `401 access_denied`
- `POST /api/superadmin/auth/setup` → `403 setup_forbidden` — setup cannot be claimed twice
- every response carried a `cf-ray` header (band `…-HYD`)

**`node scripts/verify-superadmin.mjs https://irfanpdf.pages.dev` → 71 passed, 0 failed, exit 0**

Covered, in order: the public site still answers; the sign-in page is reachable;
no public page or `robots.txt` advertises the admin route; the dashboard HTML and
every API route refuse an anonymous caller with no store or stack detail leaked;
auth responses are never cacheable; setup refuses a wrong token and refuses a
second setup; a wrong password is a generic `401` with no cookie; a right password
yields a session whose cookie is `__Host-` prefixed, `HttpOnly`, `Secure`,
`Strict`; the dashboard is served to a live session with a hash-constrained CSP;
writes without the CSRF token are refused; health reports measured checks and a
measured store latency; overview and the activity log answer with real data and
the log refuses every write attempt through its own API; backup export downloads
as a dated, never-cached attachment carrying this build's header, the account
record and the log, and the download is recorded as `backup_created`; restore
refuses missing CSRF, a wrong password, and a file that is not a backup, then
really restores and re-issues the session while retiring the old one; the version
route stages a real ZIP with its SHA-256 and entry count, downloads it back
byte-for-byte, applies it, refuses a duplicate apply, keeps history, rolls back,
and refuses non-ZIP input before anything is written; and sign-out really revokes
the session afterwards.

**Live page figures after the final deploy**: the Download Center shows
`116,136,936` bytes and `2026-12-22`, and no longer shows the superseded
`116,107,788`.

## Release alignment (same day)

The GitHub release was verified independently of any CDN cache:

- public API asset sizes and `sha256` digests for all five assets match the files
  in `Main_Application\dist` byte-for-byte;
- `HEAD` content-length on every download URL equals the new sizes;
- full downloads of `IrfanPDF_Portable.zip` (7,897,650 B) and `updates.json`
  (1,302 B) hash-identical to disk;
- the list of public releases contains only `v1.8.0`, `releases/latest` is
  `v1.8.0`, and `v1.7.0` answers `404`.

## Incidents during provisioning (resolved, no data damage)

1. The first verifier run sent a comment fragment as the setup token — a
   line-splitting mistake while writing the local secrets file. The file was
   rewritten as `KEY=VALUE` and re-parsed by marker; no wrong value was accepted.
2. That wrong-token attempt spent the in-isolate setup rate limit (`429`). The
   counters live in isolate memory, so redeploying the same content cleared them
   and setup then completed.
3. The wrangler OAuth token expired mid-session; raw API calls do not refresh it.
   Subsequent calls used wrangler subcommands (which refresh) or a `wrangler whoami`
   refresh first.
4. The publish script's own step-5 download check read CDN-cached old bytes and
   reported five failures. The independent checks above — API digests, `HEAD`
   lengths, and two full downloads — prove the live content is correct.

## Not touched

- The **preview** environment's `NEXT_PUBLIC_DOWNLOAD_BASE_URL` (pointing at the
  since-deleted `v1.7.0`) was removed on 2026-12-23 after explicit approval;
  production does not read that variable (its copy was deleted 2026-12-08).
- No DNS changes, no duplicate Cloudflare projects, no zone or account settings.
- Test evidence limitations are unchanged: TEST 2, TEST 3 and TEST 6 need a
  second physical PC and are reported as not run here.
