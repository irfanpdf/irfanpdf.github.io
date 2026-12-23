import type { Metadata } from "next";
import { canonicalFor } from "@/data/env";
import Link from "next/link";
import { PageHero, Note, Badge, Section } from "@/components/ui";
import { Icon } from "@/components/icons";
import DownloadCards from "@/components/download-cards";
import { WINDOWS_REQ } from "@/data/downloads";
import { SITE } from "@/data/site";

export const metadata: Metadata = {
  ...canonicalFor("/download"),
  title: "Download center",
  description:
    "Official Irfan PDF 1.8.0 Windows installer with version, release date, file size, SHA-256 checksum, installer type, supported Windows versions and digital signature status.",
};

const GUIDES = [
  {
    title: "Installation guide",
    href: "/docs/installation/",
    text: "Requirements, installer steps, first-run health check.",
    icon: "download" as const,
  },
  {
    title: "Update guide",
    href: "/docs/installation/#updating",
    text: `Moving from an earlier version to ${SITE.version} without losing your library.`,
    icon: "arrowRight" as const,
  },
  {
    title: "Troubleshooting",
    href: "/docs/troubleshooting/",
    text: "Nothing starts, antivirus interference, port conflicts, OCR problems.",
    icon: "wrench" as const,
  },
  {
    title: "Uninstall guide",
    href: "/docs/installation/#uninstalling",
    text: "Remove the app cleanly — and what happens to your data folder.",
    icon: "broom" as const,
  },
];

export default function DownloadPage() {
  return (
    <>
      <PageHero
        eyebrow="Download center"
        title={`Irfan PDF ${SITE.version} for Windows`}
        lede={`${WINDOWS_REQ}. The installer below was hashed and signature-checked on ${SITE.verifiedOn} — the values on this page are measurements, not estimates.`}
      >
        <Badge tone="gray">Free · no account · no telemetry</Badge>
        <Badge tone="green">
          <Icon name="check" className="h-3.5 w-3.5" strokeWidth={3} /> SHA-256 measured {SITE.verifiedOn}
        </Badge>
      </PageHero>

      <div className="container-page py-10">
        <div className="mb-6">
          <Note icon="check" title={`Rebuilt ${SITE.packageDate}, measured ${SITE.verifiedOn}`} tone="green">
            The hash and size below were measured directly on the file as it sits in the release folder
            today — SHA-256 and Authenticode status. The installer was also actually run: it installed to a
            clean folder (4,447 files, 370.4 MB) with{" "}
            <strong>server/ and web/ byte-identical to the source tree (57 and 15 files compared, 0 differ)</strong>,
            and the bundled health check passed{" "}
            <strong>PASS 20 / FAIL 0</strong> on the app&rsquo;s own 20 operations. The regression gate behind
            this release is the run of {SITE.packageGateRunOn}: <strong>{SITE.packageGateSuitesPassed} / {SITE.packageGateSuites} suites exited 0</strong> ({SITE.packageGateSuitesPassCount} PASS, {SITE.packageGateSuitesNaCount}
            recorded not applicable), <strong>{SITE.packageGateChecksPassed} of {SITE.packageGateChecks}</strong> checks executed with 0 failures — spelled
            out in the <Link href="/docs/release-notes/#gate">release notes</Link>. These packages were
            rebuilt on {SITE.packageDate}; the gate re-run over the tree they came from reads <strong>{SITE.gateResult}</strong> (run{" "}
            {SITE.gateRunOn}).
          </Note>
        </div>
        <DownloadCards />

        <div className="mt-10">
          <Note icon="info" title="Verify what you downloaded">
            On Windows you can recompute the hash with PowerShell:{" "}
            <code>Get-FileHash .\IrfanPDF_Setup_{SITE.version}.exe -Algorithm SHA256</code> and compare it with the value
            above. The installer is an Inno Setup executable and is <strong>not Authenticode-signed</strong> — a
            signature would show as <em>NotSigned</em> even on the genuine file. Code signing is listed as a planned
            item, not a present one.
          </Note>
        </div>
      </div>

      <Section title="Guides" lede="Everything needed to install, update and remove the application.">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {GUIDES.map((g) => (
            <Link key={g.href} href={g.href} className="card block p-5">
              <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900">
                <Icon name={g.icon} className="h-5 w-5" />
              </span>
              <h3 className="mt-3 font-bold text-zinc-950 dark:text-white">{g.title}</h3>
              <p className="mt-1 text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">{g.text}</p>
              <span className="mt-3 inline-block text-sm font-semibold text-brand dark:text-[#ff6b6b]">Open →</span>
            </Link>
          ))}
        </div>
      </Section>

      <Section>
        <div className="rounded-3xl border border-zinc-200 bg-zinc-50 p-6 dark:border-zinc-800 dark:bg-[#11131c]">
          <h2 className="text-lg font-extrabold text-zinc-950 dark:text-white">Supported Windows versions</h2>
          <ul className="mt-3 space-y-1.5 text-sm text-zinc-600 dark:text-zinc-400">
            <li>• {WINDOWS_REQ}</li>
            <li>• No Python, no pip, no internet connection, no account, no cloud service required</li>
            <li>• About 400 MB of disk, the shipped installation guide&rsquo;s figure for the application with its bundled runtime</li>
            <li>• Per-user install: no administrator rights needed for the EXE installer</li>
          </ul>
          <p className="mt-4 text-xs text-zinc-600 dark:text-zinc-400">
            Source: dist\IRFAN-PDF\INSTALLATION-GUIDE.md and installer\irfan_pdf.iss (ArchitecturesInstallIn64BitMode
            = x64compatible, PrivilegesRequired=lowest). Sizes measured from the package itself on 2026-12-22; the
            installer declares no minimum Windows version of its own.
          </p>
        </div>
      </Section>
    </>
  );
}
