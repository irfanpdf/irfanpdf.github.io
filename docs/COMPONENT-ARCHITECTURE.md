# Component architecture

**Stack:** Next.js 16 (App Router) · TypeScript strict · Tailwind CSS v4 · static
export (`output: "export"`). No UI framework, no icon library, no analytics, no
runtime server.

**Re-checked 2026-12-14.** Every count in the routing and component tables was
re-measured against the tree (12 feature groups, 7 flows, 6 audiences, 56 icons,
10 docs routes, all nine components present). Four grounding claims had gone
stale and are corrected below with their measurements: the sitemap and
`robots.txt` rows, the `site.ts` gate date and the `downloads.ts` measurement
date.

## Routing map (all statically exported)

| Route | File | Kind | Purpose |
|---|---|---|---|
| `/` | `app/page.tsx` | server | Home: hero, highlights, benefits, workflow, use cases, screenshots, release, download, requirements, roadmap, FAQ preview |
| `/features/` | `app/features/page.tsx` | server | Verified feature inventory (12 groups from data) |
| `/how-it-works/` | `app/how-it-works/page.tsx` | server | 7 step-by-step real workflows + test evidence per flow |
| `/use-cases/` | `app/use-cases/page.tsx` | server | 6 audiences, each line mapped to a shipped capability |
| `/compare/` | `app/compare/page.tsx` | server shell | Comparison page; table is a client island |
| `/security/` | `app/security/page.tsx` | server | Code-derived security/privacy pillars + “not verified” list |
| `/download/` | `app/download/page.tsx` | server shell | Download Center; cards are a client island (checksum copy, link states) |
| `/docs/…` (10) | `app/docs/**` | server | Sidebar documentation section (layout + home + 9 content pages) |
| *(404)* | `app/not-found.tsx` | server | Custom not-found |
| `sitemap.xml` | `app/sitemap.ts` | static | Emits every page URL once `NEXT_PUBLIC_SITE_URL` is set — the production build sets it, so the published file lists **17** URLs (measured 2026-12-14). A build without the variable emits an empty one rather than guessing |
| `robots.txt` | `app/robots.ts` | static | Allows the public pages and **disallows `/superadmin/` and `/api/superadmin/`**; the `Sitemap:` line appears only with a configured URL. Measured from production 2026-12-14: `User-Agent: *` · `Allow: /` · the two `Disallow:` lines · `Sitemap: https://irfanpdf.pages.dev/sitemap.xml` |

`app/layout.tsx` is the shell: metadata (conditional canonical/OG), pre-paint theme
script, JSON-LD `SoftwareApplication`, skip link, header, `<main>`, footer.

## Components (`src/components/`)

| Component | Type | Depends on | Notes |
|---|---|---|---|
| `site-header.tsx` | client | `logo`, `theme-toggle`, `data/site` | Sticky nav, `aria-current`, mobile disclosure (`aria-expanded/controls`), Download CTA |
| `site-footer.tsx` | server | `logo`, `data/site` | 4-column footer incl. verification line (gate numbers + date) |
| `logo.tsx` | server | `next/link` | Inline SVG product mark (icon geometry, original code) |
| `theme-toggle.tsx` | client | — | Light/dark, persists `ipdf-site-theme`, `aria-label` reflects next state |
| `icons.tsx` | server | — | 56 original stroke icons + `Icon` / `IconChip` (no CDN) |
| `ui.tsx` | server | `icons` | Primitives: `PageHero`, `Section`, `Badge`, `CtaRow`, `CheckList`, `Stat`, `ToolCard`, `Note` |
| `compare-table.tsx` | **client** | `data/comparison`, `icons` | Category filter chips + “only differences” toggle (`aria-pressed`, `aria-live` count), status pills, source markers → citation anchors, legend |
| `download-cards.tsx` | **client** | `data/downloads`, `ui`, `icons` | Per-artifact cards: metadata table, SHA-256 with copy button (`aria-live`), link state: real URL / not-configured / not-verified |
| `chat-widget.tsx` | **client** | `lib/assistant`, `icons` | Floating site assistant (mounted once in `app/layout.tsx`, on every page): matches the visitor's question against the site's own documentation and replies in a `role="dialog"` panel — **no API key, no backend, no network calls**; honest fallback + doc links; Escape closes and returns focus to the toggle |

## Data layer (`src/data/`) — single source of truth for content

| File | Feeds | Grounding |
|---|---|---|
| `site.ts` | nav, footer, all pages' version/OS/gate numbers | `server/config.py`, CHANGELOG, and three measurements kept deliberately apart: source-tree gate **2026-12-15** (53 suites, 1,936 of 2,021 checks executed), package gate **2026-11-28** (49 suites, 1,377 checks), shipped `TEST-REPORT.md` **2026-11-28** (49 suites) |
| `features.ts` | Home highlights, Features page | `docs/VERIFICATION-REPORT.md` §1 |
| `downloads.ts` | Download page, Home release card | artifact measurements **2026-11-30** (SHA-256, Authenticode status, byte counts, zip listing) — the date the file itself states; one artifact, the Windows installer |
| `comparison.ts` | Compare page + client table | vendor pages fetched 2026-10-16 (`SOURCES` with URLs + dates) |
| `roadmap.ts` | Home roadmap card | separated CURRENT (evidence)/PLANNED lists |
| `screenshots.ts` | Home + any image usage | actual files in `public/screenshots/` + real dimensions |
| `env.ts` | sitemap/robots/layout/`downloads` | `NEXT_PUBLIC_SITE_URL` — null-safe |

**Rule:** pages contain layout and wording; *facts* live in `data/*` so a
re-verification touches one file, not fifteen.

## Styling

* `app/globals.css` — Tailwind v4 (`@import "tailwindcss"`, `@custom-variant dark`,
  `@theme` tokens: brand `#cc0000`, brand-bright `#ff0000`, panel `#161926`) +
  component classes: `.btn*`, `.card`, `.eyebrow`, `.container-page`, `.skip-link`,
  `.prose-page` (typography for docs), focus-visible outline, reduced-motion block.
* Dark mode: class strategy, OS default, stored in `localStorage`, applied before
  first paint by an inline script (no flash).
* Colour: brand red on white = 5.88:1 (measured value quoted by the app's own
  changelog); dark links `#ff6b6b` = 6.3:1.

## Build/test hooks

* `npm run build` → `out/` (static), `npm run typecheck` → `tsc --noEmit`.
* `npm run test:assistant` → `scripts/test-assistant.mjs` (zero-dependency unit
  tests for `lib/assistant.ts`: question→answer routing, honest fallback, chip
  routing, reply hygiene, and that every assistant link resolves to a served route).
* Website test checklist lives in `docs/TESTING-REPORT.md`.
* No environment dependencies beyond the two optional public URL variables.
