// Download Center data. Values measured directly from the artifacts in
// Main_Application\dist on 2026-11-30 (Get-FileHash SHA256,
// Get-AuthenticodeSignature, and a direct zip listing for the file counts and
// extracted sizes); the installer was installed and its own health check run
// (PASS 20 / FAIL 0) on the same day. A URL is only ever produced from the
// release these exact files were published in - never invented.

export type Artifact = {
  id: string;
  filename: string;
  kind: "installer" | "portable";
  label: string;
  version: string;
  bytes: number;
  mib: string;
  sha256: string;
  built: string;
  installerType: string;
  windows: string;
  signature: string;
  selfContained: boolean;
  recommended: boolean;
  verified: boolean;
  note?: string;
};

export function artifactUrl(a: Artifact): string | null {
  return DOWNLOAD_BASE_URL ? `${DOWNLOAD_BASE_URL}/${a.filename}` : null;
}

export const ARTIFACTS: Artifact[] = [
  {
    id: "setup",
    filename: "IrfanPDF_Setup_1.8.0.exe",
    kind: "installer",
    label: "Windows installer",
    version: "1.8.0",
    bytes: 116107788,
    mib: "110.7 MiB",
    sha256:
      "CCE956D970CF8ADAC6D876DEF3076175147097122B60C5919039BAB6FD87FC4E",
    built: "2026-11-29",
    installerType:
      "Inno Setup 6 executable · per-user install (no administrator rights required)",
    windows: "Windows 10 (1809 or newer) or Windows 11, 64-bit",
    signature: "Not signed (Authenticode: NotSigned)",
    selfContained: true,
    recommended: true,
    verified: true,
    note:
      "Bundles its own Python runtime — nothing else to install. Adds Desktop/Start Menu shortcuts, .pdf association and an uninstall entry. Verified 2026-11-30: installed over the existing copy with all 248 files byte-identical to the source tree, the bundled health check passed PASS 20 / FAIL 0, and a browser-driven save wrote bold, italic and underline into the output PDF as real fonts (Arial-BoldMT, Arial-ItalicMT, a stroke under the underlined word).",
  },
];

// The release these exact files were published in, derived from the version
// printed on the card beside them - so the link can never name a different
// release than the files it serves. This used to come from
// NEXT_PUBLIC_DOWNLOAD_BASE_URL, which Cloudflare Production had
// pointing at v1.7.0: the installer button then 404'd, and the two ZIP
// buttons silently served the 1.7.0 bytes against 1.8.0 checksums. That
// variable was deleted from Production on 2026-12-08; nothing reads it.
// The version, the sizes and the SHA-256 values all live in this file, so
// the URL lives here too.
export const DOWNLOAD_BASE_URL: string | null =
  ARTIFACTS.length > 0
    ? `https://github.com/irfanpdf/irfanpdf-releases/releases/download/v${ARTIFACTS[0].version}`
    : null;

export const WINDOWS_REQ = "Windows 10 (1809 or newer) or Windows 11, 64-bit";
