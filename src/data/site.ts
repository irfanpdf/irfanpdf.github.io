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
  /** dist\ artifacts were rebuilt 2026-12-22 and re-hashed (SHA-256 in downloads.ts) */
  packageDate: "2026-12-22",
  /** Packages for this release were hashed, signature-checked and measured on 2026-12-22. */
  verifiedOn: "2026-12-22",
  /** Date of the most recent full gate run over the source tree
   *  (py -3.12 tests/run_regression.py), recorded in
   *  DATA_ISOLATION_TEST_REPORT.md §5. */
  gateRunOn: "2026-12-22",
  gateSuites: 53,
  /** Suites that exited 0 — every one of them. */
  gateSuitesPassed: 53,
  /** Of those, how many reported a pass rather than not applicable. */
  gateSuitesPassCount: 45,
  gateSuitesNaCount: 8,
  /** Of the checks those suites declare, this many actually executed in
   *  that run; the rest belong to the eight suites that report not
   *  applicable on this machine and are never counted as a pass. */
  gateChecks: 2021,
  gateChecksPassed: 1936,
  /** check_css_coverage reports these in its own format (505/505). */
  gateCssTotal: 505,
  gateCssMissing: 0,
  gateResult: "53 / 53 suites exit 0 — 45 PASS, 8 not applicable; 1936 / 2021 checks executed, 0 failed",
  /**
   * How that number was reached, because a bare "PASS" is not the whole story:
   * fifty-two suites declare checks summing to 2021; the fifty-third
   * (`check_css_coverage`) declares none and reports `505/505 classes defined`
   * in its own format. Of the 2021, 1936 were executed — the other 85 belong
   * to eight suites that report not applicable on this machine (rotated-image
   * fixtures, the Kotak sample, freshness re-checks and four editor/OCR suites
   * with no suitable fixture). `probe_table_layout` and `test_backups` print
   * `RESULT: PASS` in their own format rather than a bracketed tally, so their
   * rows are not double-counted. Nothing is recorded as a pass that did not run.
   */
  /** The gate over the tree the shipped 1.8.0 package was built from —
   *  TEST-REPORT.md §11 (the latest run), and the report inside the package. */
  packageGateRunOn: "2026-12-18",
  packageGateSuites: 53,
  packageGateSuitesPassed: 53,
  packageGateSuitesPassCount: 45,
  packageGateSuitesNaCount: 8,
  packageGateChecks: 2021,
  packageGateChecksPassed: 1936,
  packageGateCssTotal: 505,
  packageGateCssMissing: 0,
  packageGateResult:
    "53 / 53 suites exit 0 — 45 PASS, 8 not applicable; 1936 / 2021 checks executed, 0 failed",
  /** The test report shipped inside the package: TEST-REPORT.md, run of 2026-12-18 */
  shippedReportSuites: 53,
  shippedReportChecks: 2021,
  shippedReportOn: "2026-12-18",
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
