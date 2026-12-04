// Site-wide constants. Every value here comes from the project inspection
// (see docs/VERIFICATION-REPORT.md). Do not invent values.

export const SITE = {
  name: "Irfan PDF",
  tagline: "Your Documents. Your Control.",
  subtitle:
    "View, organize, convert, search, and work with PDF documents using a practical Windows desktop application.",
  version: "1.8.0",
  /** Annotated release tag `release-1.8.0-20261113` (the state certified as 1.8.0). */
  releaseDate: "2026-11-13",
  /** dist\ artifacts were rebuilt 2026-11-29 and re-hashed (SHA-256 in downloads.ts) */
  packageDate: "2026-11-29",
  /** Packages for this release were hashed, signature-checked and listed on 2026-11-30. */
  verifiedOn: "2026-11-30",
  /** Date of the most recent full gate run (py -3.12 tests/run_regression.py). */
  gateRunOn: "2026-11-28",
  gateSuites: 49,
  gateSuitesPassed: 49,
  /** Of the checks those suites declare, this many actually executed in
   *  that run; the rest belong to the eight suites that report not
   *  applicable on this machine and are never counted as a pass. */
  gateChecks: 1462,
  gateChecksPassed: 1377,
  /** check_css_coverage reports these in its own format (464/464). */
  gateCssTotal: 464,
  gateCssMissing: 0,
  gateResult: "49 / 49 suites exit 0 — 41 PASS, 8 not applicable; 1377 / 1462 checks executed, 0 failed",
  /**
   * How that number was reached, because a bare "PASS" is not the whole story:
   * forty-eight suites declare checks summing to 1462; the forty-ninth
   * (`check_css_coverage`) declares none and reports `464/464 classes defined`
   * in its own format. Of the 1462, 1377 were executed — the other 85 belong
   * to eight suites that report not applicable on this machine (rotated-image
   * fixtures, the Kotak sample, freshness re-checks and four editor/OCR suites
   * with no suitable fixture). `probe_table_layout` and `test_backups` print
   * `RESULT: PASS` in their own format rather than a bracketed tally, so their
   * rows are not double-counted. Nothing is recorded as a pass that did not run.
   */
  gateNote:
    "The 1.8.0 gate ran on 2026-11-28: 49 of 49 suites exited 0 (41 PASS, 8 recorded not applicable and never counted as a pass) with 1377 of 1462 declared checks executed and 0 failures. The 8 not-applicable suites account for the remaining 85 checks; they are listed by name in TEST-REPORT.md rather than dropped. The Windows installer on the Download Center was built 2026-11-29 from that source and re-hashed.",
  /** TEST-REPORT.md, generated 2026-11-28 */
  shippedReportSuites: 49,
  shippedReportChecks: 1462,
  os: "Windows 10 (1809 or newer) or Windows 11, 64-bit",
  publisher: "Irfan PDF",
} as const;

export type NavItem = { label: string; href: string };

export const MAIN_NAV: NavItem[] = [
  { label: "Features", href: "/features/" },
  { label: "How it works", href: "/how-it-works/" },
  { label: "Use cases", href: "/use-cases/" },
  { label: "Compare", href: "/compare/" },
  { label: "Security", href: "/security/" },
  { label: "Docs", href: "/docs/" },
];

export const DOCS_NAV: NavItem[] = [
  { label: "Documentation home", href: "/docs/" },
  { label: "Installation", href: "/docs/installation/" },
  { label: "OCR guide", href: "/docs/ocr-guide/" },
  { label: "Conversion guide", href: "/docs/conversion-guide/" },
  { label: "Troubleshooting", href: "/docs/troubleshooting/" },
  { label: "FAQ", href: "/docs/faq/" },
  { label: "Release notes", href: "/docs/release-notes/" },
  { label: "Contact & support", href: "/docs/contact/" },
  { label: "Privacy policy", href: "/docs/privacy/" },
  { label: "Terms of use", href: "/docs/terms/" },
];
