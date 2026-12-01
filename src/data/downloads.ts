// Download Center data. Values measured directly from the artifacts in
// Main_Application\dist on 2026-11-30 (Get-FileHash SHA256,
// Get-AuthenticodeSignature, and a direct zip listing for the file counts and
// extracted sizes); the installer was installed and its own health check run
// (PASS 20 / FAIL 0) on the same day. A URL is only ever produced from
// NEXT_PUBLIC_DOWNLOAD_BASE_URL - never invented.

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

export const DOWNLOAD_BASE_URL: string | null =
  process.env.NEXT_PUBLIC_DOWNLOAD_BASE_URL?.replace(/\/+$/, "") || null;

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
  {
    id: "professional",
    filename: "IRFAN-PDF-PROFESSIONAL.zip",
    kind: "portable",
    label: "Portable package (self-contained)",
    version: "1.8.0",
    bytes: 155978521,
    mib: "148.8 MiB",
    sha256:
      "DAE73C123BE4691A20F7AC53D3E8A0860CA3AA72E25F082EE10758CB409BAAA3",
    built: "2026-11-29",
    installerType:
      "ZIP archive · extract and run START-APPLICATION\\START-APPLICATION.bat",
    windows: "Windows 10 (1809 or newer) or Windows 11, 64-bit",
    signature: "n/a (ZIP archives are not Authenticode-signed)",
    selfContained: true,
    recommended: false,
    verified: true,
    note:
      "4,466 files (366.1 MiB extracted) including Application\\runtime (4,195 files, 355.8 MiB, bundled Python) and the shipped test suite — runs on a PC that has never had Python installed. Verified 2026-11-30 by hashing the artifact and running the package test suite against these final builds (52 / 52).",
  },
  {
    id: "portable-source",
    filename: "IrfanPDF_Portable.zip",
    kind: "portable",
    label: "Source package (needs Python)",
    version: "1.8.0",
    bytes: 7806962,
    mib: "7.4 MiB",
    sha256:
      "99596297419796EBB2148C49D214F658D26600D90A205BD5DFAB7615FFB4035D",
    built: "2026-11-29",
    installerType: "ZIP archive · application sources only (no bundled runtime)",
    windows: "Windows 10/11, 64-bit, with Python 3.10 or newer and requirements.txt",
    signature: "n/a (ZIP archives are not Authenticode-signed)",
    selfContained: false,
    recommended: false,
    verified: true,
    note:
      "The application sources: 83 files, no bundled Python, so it needs the PC's own Python 3.10+ and one `pip install -r requirements.txt` (the `README.txt` inside says exactly that, and `start_portable.bat` sits in the folder root). Verified 2026-11-29 by hashing the artifact and listing its contents: no Python binary, no bundled test suite. Pick this only if you already have Python; otherwise use the installer or the Professional package.",
  },
];

export const WINDOWS_REQ = "Windows 10 (1809 or newer) or Windows 11, 64-bit";
