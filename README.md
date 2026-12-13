# IRFAN PDF — Official Website

Static marketing/documentation website for the **Irfan PDF 1.8.0** Windows desktop
application. Built with **Next.js 16 (App Router) + TypeScript + Tailwind CSS v4**,
exported fully statically (`output: "export"`) so it can be hosted anywhere — or
opened from a folder.

The application itself lives in a sibling folder (`..\Main_Application`) and is
**not modified** by this project. Every product claim on the site is grounded in
the project's own code, changelog and test suite — see
[`docs/VERIFICATION-REPORT.md`](docs/VERIFICATION-REPORT.md).

---

## Quick start

```powershell
cd <path-to-this-repo>
npm install          # once
npm run dev          # development server → http://localhost:3000
npm run build        # static export → out\
npm run typecheck    # tsc --noEmit
```

Node 20+ (tested with Node 24.20.0, npm 11.19.0).

## Build instructions (production)

```powershell
$env:NEXT_PUBLIC_SITE_URL = "https://your-domain.example"        # optional, see below
npm run build
```

The site builds **without** any variable. Behaviour:

| Variable | Unset (default) | Set |
|---|---|---|
| `NEXT_PUBLIC_SITE_URL` | canonical / Open Graph / Twitter URL **omitted**, `robots.txt` without sitemap line, `sitemap.xml` empty | per-page canonical (17 pages), full OG + JSON-LD URL, populated `sitemap.xml` + sitemap line in `robots.txt` |

**Download URLs are not an environment variable.** The Download Center links to the
exact release the published files came from — the URL is derived from the version in
`src/data/downloads.ts`, the same file that carries each file's size and SHA-256, so a
link can never name a different release than the files it serves. `.env.example`
documents the remaining variable.

Ready-made free-deployment path (GitHub Pages + GitHub Releases, step by step): see
[`docs/PUBLISH-GITHUB.md`](docs/PUBLISH-GITHUB.md).

Pages stay indexable in both states (`robots: index, follow`) — only URLs that
cannot be verified are omitted. Each page declares its own canonical through
`canonicalFor(path)` in `src/data/env.ts`, so no page can inherit another page's
canonical URL.

## Deployment

The build produces a static site in `out\`:

```powershell
npm run build
# publish out\ to any static host (IIS, nginx, GitHub Pages, S3, Netlify, …)
# or preview locally:
npx serve out
```

Notes:

1. `out\sitemap.xml` is empty until `NEXT_PUBLIC_SITE_URL` is set — rebuild with it
   before going live.
2. Downloads point at the GitHub release the files were published in
   (`irfanpdf/irfanpdf-releases`); the exact name, size and SHA-256 of each file live
   in `src/data/downloads.ts`. The installer is 110.7 MiB.
3. The site sets **no cookies** and includes **no analytics** — only a
   `localStorage` key (`ipdf-site-theme`) for the light/dark switch.
4. **Windows builds only:** `npm run build` ends with `node scripts/flatten-rsc.mjs`.
   This repairs a known upstream defect (vercel/next.js#85374) where a Windows
   static export writes RSC payloads into nested folders
   (`out\download\__next.download\__PAGE__.txt`) that the browser never requests,
   so every `<Link>` prefetch 404s. The script copies each payload to the flat
   name the client asks for. It is harmless on Linux/macOS builds and can be
   dropped once vercel/next.js#99058 ships.
5. **Security headers:** the build also runs `node scripts/gen-headers.mjs`, which
   hashes every executable inline script in the export and writes `out/_headers`
   (Content-Security-Policy + nosniff, DENY, Referrer-Policy, Permissions-Policy,
   COOP/CORP, HSTS) for hosts that support them — Cloudflare Pages and Netlify.
   It writes **two tiers** — a catch-all fallback rule plus one strict per-page rule
   carrying only that page's hashes — because Cloudflare caps every `_headers` line at
   2,000 chars and the single union policy was 2,516 (the build fails if either that
   limit or the 100-rule limit would be exceeded). The policy is **live and verified at
   `https://irfanpdf.pages.dev`** (Cloudflare Pages, deployed and checked 2026-10-25);
   **GitHub Pages ignores `_headers`**, which is why the legacy `irfanpdf.github.io`
   URL was unpublished on 2026-10-30 and now returns 404 rather than serving without
   them. See [`docs/SECURITY-HARDENING.md`](docs/SECURITY-HARDENING.md)
   for the measured headers and browser verification (0 CSP violations), and
   [`docs/CLOUDFLARE-PAGES-MIGRATION.md`](docs/CLOUDFLARE-PAGES-MIGRATION.md) for the
   deployment record and rollback.

## Testing this site

```powershell
npm run typecheck        # tsc --noEmit
npm run test:assistant   # site-assistant routing/fallback/link unit tests (206 checks)
npm run build            # static export + payload adapter + out/_headers generator
node test-server.js      # serves out\ on http://127.0.0.1:8123
node scripts/serve-headers.mjs   # same, but WITH the security headers (:8124)
node scripts/check-live-headers.mjs http://127.0.0.1:8124   # header assertions, PASS/FAIL
node crawl.js            # routes, internal links, assets, 404, content checks
```

`crawl.js` exits non-zero on any failure, so it also works as a post-deploy smoke
test against a live URL (`node crawl.js https://your-domain`). Results of the last
full run — executed 2026-10-16 to 2026-10-22: 20/20 routes, 0 broken internal links,
313/313 assets, Lighthouse accessibility 1.00 on all 17 pages in light *and* dark,
plus install / upgrade / uninstall verification of the application — are in
[`docs/TESTING-REPORT.md`](docs/TESTING-REPORT.md). Those figures describe the site as
it was then: it now ships 22 HTML files, including the Super Admin pages, and the
crawl run against production on 2026-12-13 reported 347 checks, 0 failed.

## Project layout

```
irfan-pdf-website/
├─ src/
│  ├─ app/                  # App Router pages (all routes statically exported)
│  │  ├─ layout.tsx         # metadata, theme bootstrap, JSON-LD, header/footer
│  │  ├─ page.tsx           # Home
│  │  ├─ features/ how-it-works/ use-cases/ compare/ security/ download/
│  │  ├─ docs/              # documentation section (sidebar layout) + 9 sub-pages
│  │  ├─ not-found.tsx      # custom 404
│  │  ├─ sitemap.ts robots.ts
│  │  └─ globals.css        # Tailwind v4 + design tokens + prose styles
│  ├─ components/           # header, footer, logo, icons, ui primitives,
│  │                        # compare-table (client), download-cards (client),
│  │                        # chat-widget (client floating assistant)
│  ├─ lib/
│  │  └─ assistant.ts       # assistant knowledge base + matcher (pure, testable)
│  └─ data/                 # verified content: site, features, downloads,
│                            # comparison (with citations), roadmap, screenshots, env
├─ public/
│  ├─ favicon.ico           # the real application icon (IrfanPDF.ico)
│  └─ screenshots/          # real captures from the running app (2026-10-16)
├─ scripts/flatten-rsc.mjs  # post-build fix for next.js#85374 (Windows export)
├─ scripts/gen-headers.mjs   # builds out/_headers (CSP with script hashes, fail-closed)
├─ scripts/serve-headers.mjs # local server that enforces out/_headers (browser testing)
├─ scripts/test-assistant.mjs # unit tests for the site assistant
├─ test-server.js           # zero-dependency static server used by testing
├─ crawl.js                 # route/link/asset crawler (exits non-zero on failure)
├─ docs/                    # verification, testing, risk, roadmap, assets reports
└─ out/                     # build output (static)
```

See [`docs/COMPONENT-ARCHITECTURE.md`](docs/COMPONENT-ARCHITECTURE.md) for the
component inventory.

## Content rules (do not relax)

* **Never** add a feature, date, price, checksum or URL that is not backed by the
  project files listed in `docs/VERIFICATION-REPORT.md`.
* Competitor claims must keep their source markers (`[A1]`, `[F1]`, …) and the
  verification date.
* Roadmap: planned items live in `src/data/roadmap.ts` under `PLANNED` and are
  always labelled “Planned / Future”.
* “Not Verified” is a valid and required answer where evidence is missing.

## Reports (deliverables)

| Report | File |
|---|---|
| Verification report (STEP 1 inspection) | `docs/VERIFICATION-REPORT.md` |
| Testing report (site + application verification) | `docs/TESTING-REPORT.md` |
| Missing items | `docs/MISSING-ITEMS.md` |
| Risk report | `docs/RISK-REPORT.md` |
| Roadmap (current vs planned) | `docs/ROADMAP.md` |
| Asset inventory | `docs/ASSET-INVENTORY.md` |
| Component architecture | `docs/COMPONENT-ARCHITECTURE.md` |
| Security hardening (headers, CSP, verification) | `docs/SECURITY-HARDENING.md` |
| Full-site analysis (2026-10-25: security, deps, integrity, exposure) | `docs/WEBSITE-ANALYSIS.md` |
| Cloudflare Pages migration record (performed 2026-10-25, live at `irfanpdf.pages.dev`) | `docs/CLOUDFLARE-PAGES-MIGRATION.md` |
| Build & deployment instructions | this file |
