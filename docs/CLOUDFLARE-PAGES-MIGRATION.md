# Cloudflare Pages migration — runbook for the security headers

**Status: PERFORMED 2026-10-25.** The site is live at **`https://irfanpdf.pages.dev`**
with the full header policy, verified end to end (results in §4). The steps below are
what was actually done, in order, with the values that were used — kept as the record of
the deployment and the reference for the next one (rollback, re-create, or a second
project).

**Why it was needed:** the site was served by GitHub Pages, which cannot send custom
response headers — so the browser-verified policy in
[`SECURITY-HARDENING.md`](SECURITY-HARDENING.md) was deployed but inert (finding **S1**
in [`WEBSITE-ANALYSIS.md`](WEBSITE-ANALYSIS.md)). The chosen path is **Cloudflare Pages
with no custom domain** (decision, 2026-10-25), because you don't own a domain and
`*.github.io` cannot be proxied through Cloudflare.

---

## 1. What was fixed in the repo so this works at all

Cloudflare documents two hard limits for a `_headers` file: **100 rules** and **2,000
characters per line** (counting indentation and the header name). The policy as first
written violated the second:

| | chars | result on Cloudflare |
|---|---|---|
| Single `/*` CSP with the union of all 40 hashes | **2,516** | line over the limit → rule dropped → **site ships with no CSP** (pre-merge numbers; see the same-day update below, which took Windows to 20 hashes / 1,409 chars) |
| Hashes that fit in one line / hashes needed | **29** / **40** | can't be made to fit *as originally written* |

`scripts/gen-headers.mjs` was rewritten to emit **two tiers** — a catch-all rule plus one
strict per-page rule with that page's own 4–9 hashes (567–842 chars). A real page matches
both and browsers **intersect** the two
policies, so the effective script rule stays hash-only. This was proven in a real browser
before the change (a single header value containing `policyA, policyB` ran the hashed
control script and blocked the unhashed one — identical to two header fields), and
`scripts/serve-headers.mjs` reproduces Cloudflare's comma-join locally so what is tested
is what would ship.

**Same-day update (2026-10-25, commit `3f204c5`):** the catch-all's `unsafe-inline` was
replaced by the **union of all hashes** wherever that fits the 2,000-char line — on
Cloudflare's Linux builder it **does** (live-measured: 1,463-char line, 21 hashes), which
closes residual §6.9 (the 404 page is hash-constrained too). Windows builds still needed
40 hashes = 2,516 chars at that point and kept the fallback below, with a loud build
warning.

**Same-day update 2 (the fallback is gone locally too):** a new build step,
`scripts/merge-inline-scripts.mjs`, joins adjacent inline scripts before `gen-headers`
hashes them, taking the Windows export from 99 scripts / 40 hashes to 60 / **20** — so
the local build now prints the strong line as well. See `SECURITY-HARDENING.md` §6 item
9 for the full local verification (checker PASS with no flag, browser 0 CSP violations
on 9 routes).

Current build output, from `npm run build` (a **Windows** build):

```
merge-inline-scripts: 20 HTML file(s), 99 inline script(s) -> 60 (20 run(s) merged, 39 element(s) absorbed) in 20 file(s)
merge-inline-scripts: unique inline-script bodies after merge: 20
gen-headers: scanned 20 HTML file(s), 60 inline executable script(s) -> 20 unique SHA-256 hash(es)
gen-headers: 58 rules (1 catch-all + 57 strict per-page) / limit 100; longest line 1436 chars / limit 2000
gen-headers: catch-all CSP = 1409 chars (strong: 20 hashes, no unsafe-inline); strict CSP per page = 518–518 chars
```

On the Linux build Cloudflare runs (before that merge step existed) the same command
printed `catch-all CSP = 1463 chars (strong: 21 hashes, no unsafe-inline)` — the value
length matched the live header exactly (1,463), measured from the response, not assumed.

The generator now **fails the build** if any line exceeds 2,000 chars or the rule count
exceeds 100, so a future growth in page count cannot silently produce a file a real host
would drop.

---

## 2. The steps (in order) — all performed 2026-10-25

### 2.1 Create the account — *done*

A free account already existed by the time this ran (session: `[personal email redacted]`).
The one step that genuinely could not be automated was **GitHub's OAuth sign-in** when
Cloudflare asked to connect the repository — that required the `irfanpdf` account's
credentials and was completed by hand in the browser.

### 2.2 Create the Pages project — *done via the dashboard*

Path actually taken (Cloudflare's dashboard now buries Pages behind the newer
Workers+assets flow):

*Workers & Pages* → **Create application** → **"Continue to Pages"** (legacy Pages
workflow — the one that reads `_headers`) → **Import an existing Git repository** →
**Connect GitHub** (OAuth, hand-completed) → select **`irfanpdf/irfanpdf.github.io`** →
**Begin setup**.

| Setting | Value used |
|---|---|
| Project name | `irfanpdf` → **`irfanpdf.pages.dev`** |
| Production branch | `main` |
| Build command | `npm run build` (runs `next build && flatten-rsc && gen-headers`) |
| Build output directory | `out` |
| Root directory | blank (repo root) |
| Framework preset | `None` |
| Node version | env **`NODE_VERSION` = `24`** → Cloudflare installed `node-v24.22.1-linux-x64` |

### 2.3 Environment variables — *set before the first deploy, as required*

Entered in the create-project form (they live under **Settings → Environment
variables** afterwards):

| Name | Value used | Why it matters |
|---|---|---|
| `NODE_VERSION` | `24` | repo is tested on Node 24 (24.20.0 local; Cloudflare used 24.22.1) |
| `NEXT_PUBLIC_SITE_URL` | `https://irfanpdf.pages.dev` | Without it the export deliberately omits canonical/OG URLs and emits a 110-byte empty sitemap. The GitHub Pages build took its equivalent from the Actions `SITE_URL` variable, but Pages was retired on 2026-10-30 — Cloudflare's copy is now the only one that reaches a deployed page. |

There is deliberately **no** download-URL variable. The Download Center's href is
derived from `src/data/downloads.ts` — the same file that holds each file's name,
size and SHA-256 — so the link can never name a release its checksums do not
belong to. A `NEXT_PUBLIC_DOWNLOAD_BASE_URL` row pointing at `v1.7.0` was entered
here at the first deploy, was superseded on 2026-12-04 when `e312ebe` began deriving
the URL instead, and is read by nothing; any copy still sitting in **Settings →
Environment variables** is stale and can be deleted without a redeploy.

Re-check 2026-12-08: that copy is gone. Production → Settings → Variables and
secrets now lists exactly two rows, `NODE_VERSION` and `NEXT_PUBLIC_SITE_URL`.

Verified against the deployed HTML: canonical + `og:url` =
`https://irfanpdf.pages.dev/`, sitemap 2,929 B with `pages.dev` locations, and a
single download href pointing at the `1.8.0` release asset, "not configured" absent.

`_headers` in `out/` is picked up automatically — **no** extra configuration, and (because
the site is a pure static export with no Pages Functions) there is no exception that would
bypass it.

### 2.4 The decision only you can make: what happens to `irfanpdf.github.io`

**Decision taken: run both.** GitHub Pages keeps serving the old URL (header-less, so old
links never break); Cloudflare serves `irfanpdf.pages.dev` with the headers, and
`NEXT_PUBLIC_SITE_URL` points canonical/OG/sitemap at the new URL so search engines
consolidate there. Verified after the cutover: `irfanpdf.github.io` → 200,
`Server: GitHub.com`, no CSP.

> **Superseded 2026-10-30 — the owner reversed "run both" and retired the old host.**
> GitHub Pages was **unpublished** (site now `404`, `ACAO: *` gone) and the
> `deploy-site-to-pages` workflow disabled so it cannot rebuild. Canonical/OG/sitemap
> were already pointing at `pages.dev` on both hosts and the built site referenced the
> old host nowhere (the `security.txt` matches are `github.com/…` repo links), so the
> SEO premises of this decision had already been satisfied before it was reversed.
> Full record, measurements and rollback: `PHASE2-RECORDS.md` §12. This section is kept
> unchanged below so the history of the decision survives.

**Side-effect found by measuring, then FIXED the same day (2026-10-25):** the GitHub
Pages build has its own `SITE_URL` repository variable, so initially **each host declared
itself canonical** — `github.io` → `github.io`, `pages.dev` → `pages.dev` — and engines
would have seen two competing self-canonical pages instead of consolidating. Fix applied
with your approval: the GitHub Actions repository variable `SITE_URL` was changed to
`https://irfanpdf.pages.dev` (Settings → Secrets and variables → Actions → Variables) and
run #6 re-run (the first attempt had started before the variable change). Verified after
the rebuild on **both** hosts:

| | `irfanpdf.github.io` (GitHub Pages) | `irfanpdf.pages.dev` (Cloudflare) |
|---|---|---|
| canonical | `https://irfanpdf.pages.dev/` | `https://irfanpdf.pages.dev/` |
| `og:url` | `https://irfanpdf.pages.dev/` | `https://irfanpdf.pages.dev/` |
| deep page (`/features/`) | `https://irfanpdf.pages.dev/features/` | same |
| sitemap `<loc>` | 17 entries, all `pages.dev` | 17 entries, all `pages.dev` |
| CSP headers | absent (GitHub Pages limitation) | present |

Only the *URLs* the old host advertises changed — it still serves the old header-less
content at the old address, so old links keep working.

The alternatives, for the record:

| Option | Effect |
|---|---|
| **Run both** *(chosen)* | Old URL keeps working header-less; new URL carries the policy; canonical/OG/sitemap point at `pages.dev`. |
| **Disable GitHub Pages** after cutover | Old URL starts returning 404. Anywhere the old URL is written (README badges, third-party links, search index) breaks. |
| **Don't migrate** | S1 stays open forever; no headers. |

Revisit this whenever the SEO trade-off changes — it is a content call, not a security one.

### 2.5 Verify after the first deploy — *done, results in §4*

```powershell
node scripts/check-live-headers.mjs https://irfanpdf.pages.dev   # ended: OVERALL: PASS
node crawl.js https://irfanpdf.pages.dev                         # ended: OVERALL: PASS
```

Plus a browser pass: **0 "Content Security Policy" messages** on 7 routes, theme toggle,
assistant and SPA navigation working. The checker asserts, per route: every required header
present, `nosniff`/`DENY`/`Referrer-Policy` values correct, the **strict** tier (with
`sha256-` hashes) on real routes, the **catch-all** tier on an unmatched URL, a real 404
for unknown paths, and that `/_headers` itself is not downloadable.

### 2.6 Rollback — zero risk

Delete the Cloudflare Pages project. The GitHub Actions workflow was never touched, so
`irfanpdf.github.io` has been serving continuously throughout and needs nothing to resume
being the only origin.

> **Do not follow the paragraph above as written.** Since 2026-10-30 GitHub Pages is
> unpublished: `irfanpdf.github.io` returns **404** and the `deploy-site-to-pages`
> workflow is disabled (both re-measured 2026-12-13). There is no second origin, so
> deleting the Cloudflare Pages project today would leave the site with **nothing
> serving at all**. The way back is to restore the Cloudflare Pages project against this
> repository's `main`; if you would rather fall back on GitHub Pages, re-enable it and
> confirm `https://irfanpdf.github.io/` answers `200` **before** removing anything.

---

## 3. What stays open after this

- **Residual §6.9** of `SECURITY-HARDENING.md` — **CLOSED 2026-10-25, in-repo, no
  Worker/domain needed.** The catch-all CSP now carries the **union of all hashes**
  instead of `unsafe-inline` whenever that fits the 2,000-char line, and the deployed
  Linux build fits (live measured: 1,463-char catch-all, 21 hashes, checker PASS
  without flags). A second step the same day (`scripts/merge-inline-scripts.mjs`)
  removed the local Windows divergence too. A custom domain is therefore optional for
  its own sake only (below).
- **Custom domain (optional):** ~$7–15/yr, then the site gets a permanent name of its own
  and `includeSubDomains` HSTS becomes meaningful.
- **S3** (`security.txt`) — **DONE 2026-10-25** (GitHub private vulnerability reporting as
  the contact; 200 on both hosts, RFC fields verified) — see `WEBSITE-ANALYSIS.md` §2 S3.
- **`irfanpdf.github.io`'s fate** (§2.4): ~~"run both" is in force; disabling GitHub Pages
  remains an SEO decision.~~ **Decided 2026-10-30: retired** — Pages unpublished, deploy
  workflow disabled; see `PHASE2-RECORDS.md` §12.
- **Conflicting canonicals** (§2.4): **fixed 2026-10-25** — `SITE_URL` variable changed to
  `https://irfanpdf.pages.dev`, workflow re-run, both hosts verified pointing canonical +
  `og:url` + sitemap at the new URL. Nothing further to do here.
- **Maintenance:** Cloudflare rebuilds on every push to `main`, so `gen-headers` re-runs
  there each time — no manual hash work. The `NEXT_PUBLIC_*` values are Cloudflare's own
  copy and the only ones that reach a deployed page: `deploy-site-to-pages` has been
  `disabled_manually` since 2026-10-30 (confirmed through the Actions API), and the one
  workflow still reading `vars.SITE_URL` is `backup-and-verify`, which builds only to
  prove the repository still builds and never deploys. No workflow reads
  `DOWNLOAD_BASE_URL` at all, so there is no second copy of the download URL to sync.

---

## 4. Results of the first deploy (2026-10-25)

| Evidence | Result |
|---|---|
| Deployment | **Success** — "Your project is deployed to Region: Earth", built from commit `c743f96` |
| Cloudflare's build log (the line that matters) | `gen-headers: 58 rules (1 catch-all + 57 strict per-page) / limit 100; longest line 572 chars / limit 2000` — the two-tier file survived the host's own builder; the pre-fix 2,516-char line would have been dropped |
| Node | `NODE_VERSION=24` honoured → `node-v24.22.1-linux-x64` |
| `check-live-headers.mjs https://irfanpdf.pages.dev` | **OVERALL: PASS** |
| `crawl.js https://irfanpdf.pages.dev` | **OVERALL: PASS** |
| Browser, 7 routes | **0 CSP violations / 0 console errors**; theme toggle, assistant, SPA nav work |
| Headers on `/` | `Server: cloudflare` + `CF-RAY`; CSP (both tiers, comma-joined), `nosniff`, `DENY`, `Referrer-Policy`, `Permissions-Policy`, COOP, CORP, `X-Permitted-Cross-Domain-Policies`, HSTS |
| Env vars | canonical/`og:url` = `pages.dev`, sitemap 2,929 B, three working download links |
| `irfanpdf.github.io` | ~~still 200 / `Server: GitHub.com` / no CSP ("run both")~~ → **`404` since 2026-10-30** (unpublished; `PHASE2-RECORDS.md` §12) |
| Canonical unification (later the same day, approved) | Actions `SITE_URL` variable changed to `https://irfanpdf.pages.dev` + run #6 re-run → **both** hosts now serve canonical/`og:url` = `pages.dev`, deep-page canonicals and the 17-entry sitemap included (evidence table in §2.4) |

**Measured quirk, recorded rather than smoothed over:** the Cloudflare (Linux) build
hashed **80 inline scripts → 21 hashes** (longest line 572) where the local (Windows)
build produced **99 → 40** (longest line 842). Cause established by diffing the HTML:
Windows `next build` emits the RSC payload as several `self.__next_f.push(...)` scripts,
Linux emits the same bytes as one large script — same content, different chunking. Safe
by construction because `gen-headers` hashes the HTML from its own build; **do not copy an
`_headers` file between the two builds.** Full write-up: `SECURITY-HARDENING.md` §5.5.

**Also observed, and later disproved (2026-10-28):** `Access-Control-Allow-Origin: *` was
present on `pages.dev` even though our `_headers` never declared it, so it was written up
here as an unavoidable host default (finding S2). It turned out to be removable: Cloudflare
`_headers` values override what Cloudflare ordinarily sends, and `! <header-name>` detaches
a header. The header is now absent on `pages.dev` (verified live); `github.io` still sends
it from GitHub's own defaults. *(Update 2026-10-30: `github.io` was unpublished, so it
sends no such header any more — `404`, measured in `PHASE2-RECORDS.md` §12.)*

---

**Note on commit SHAs (added 2026-10-27):** repository history was
rewritten on this date to purge personal data - see `PHASE2-RECORDS.md` §8.
The SHA(s) referenced above ("3f204c5", "c743f96") are **pre-rewrite** commits: they no
longer exist on the remote and are preserved only inside the local
`SECURITY_BACKUPS` bundles; their rewritten equivalents are listed in the
§8 mapping table. The original values were deliberately left untouched here -
they record what was actually built, deployed and measured at the time.
