"use client";

/* The backup & restore panel (phase 3).
 *
 * TWO REAL ACTIONS, NO DECORATION
 *   - Download asks GET /api/superadmin/backup for the actual file and saves
 *     it through a blob URL, so the bytes on disk are the bytes the server
 *     produced. The summary under the button is parsed from that same
 *     response, not from a second guess about what the server holds.
 *   - Restore uploads a file the operator picked, together with a proof of
 *     the CURRENT password, and reports exactly what the server says it did
 *     - including any day that failed to write. The server validates the file
 *     field by field and refuses anything it does not like, so the preview
 *     below is a preview, never a promise: the counts shown after a restore
 *     are the counts the server returned.
 *
 * WHY THE PASSWORD IS ASKED FOR AGAIN
 * The file itself contains the value the password is checked against, which
 * is the point of a backup - but it also means a restore can replace the
 * credential. The endpoint therefore requires a fresh proof of the current
 * password (see functions/api/superadmin/restore.ts), and this panel derives
 * it here with the same PBKDF2 parameters the sign-in form uses.
 *
 * Same KDF helpers as auth-panel.tsx and shell.tsx: each client component
 * carries its own so it can be read on its own.
 */

import { useRef, useState } from "react";

interface Props {
  csrfToken: string;
  clientSalt: string;
  clientIterations: number;
  /** After a restore re-issues the session, the shell must re-read it. */
  onRestored: () => void;
}

interface FileSummary {
  name: string;
  bytes: number;
  formatOk: boolean;
  version: number | null;
  exportedAt: string | null;
  days: number;
  events: number;
  hasAccount: boolean;
  truncated: boolean;
  corruptDays: number;
}

interface RestoreResult {
  accountRestored: boolean;
  auditDaysRestored: number;
  eventsRestored: number;
  writeFailures: number;
  exportedAt: string | null;
}

/** Largest body the restore endpoint accepts - kept in step with the server. */
const MAX_RESTORE_BYTES = 512 * 1024;

function formatTimeMs(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

async function deriveProof(password: string, saltHex: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

function messageOf(body: Record<string, unknown>, fallback: string): string {
  return typeof body.message === "string" && body.message.length > 0 ? body.message : fallback;
}

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-25" />
      <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** Read whatever the file actually holds; the server re-checks all of it. */
function summarise(name: string, bytes: number, raw: unknown): FileSummary {
  const file = (raw ?? {}) as Record<string, unknown>;
  const audit = (file.audit ?? {}) as Record<string, unknown>;
  const days = Array.isArray(audit.days) ? audit.days : [];
  let events = 0;
  for (const day of days) {
    const list = (day as Record<string, unknown> | null)?.events;
    if (Array.isArray(list)) events += list.length;
  }
  const exportedAt = typeof file.exportedAt === "string" ? file.exportedAt : null;
  return {
    name,
    bytes,
    formatOk: file.format === "irfanpdf-superadmin-backup",
    version: typeof file.version === "number" ? file.version : null,
    exportedAt: exportedAt && !Number.isNaN(Date.parse(exportedAt)) ? exportedAt : null,
    days: days.length,
    events,
    hasAccount: file.account !== null && file.account !== undefined,
    truncated: audit.truncated === true,
    corruptDays: typeof audit.corruptDays === "number" ? audit.corruptDays : 0,
  };
}

export function BackupPanel({ csrfToken, clientSalt, clientIterations, onRestored }: Props) {
  const [busy, setBusy] = useState<null | "download" | "restore">(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState<FileSummary | null>(null);
  const [pending, setPending] = useState<{ summary: FileSummary; raw: unknown } | null>(null);
  const [password, setPassword] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [result, setResult] = useState<RestoreResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function download() {
    setBusy("download");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/superadmin/backup");
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = {};
      }
      if (!res.ok) {
        setError(messageOf(body, `The backup could not be created (${res.status}).`));
        return;
      }

      const disposition = res.headers.get("content-disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const fileName = match?.[1] ?? `irfanpdf-superadmin-backup-${new Date().toISOString().slice(0, 10)}.json`;
      const parsed = JSON.parse(text) as unknown;
      const summary = summarise(fileName, new Blob([text]).size, parsed);

      // Save exactly these bytes. The URL is revoked on the next tick so the
      // click has definitely consumed it.
      const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);

      setSaved(summary);
      setNotice(`Saved ${fileName}.`);
    } catch {
      setError("The server could not be reached.");
    } finally {
      setBusy(null);
    }
  }

  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    setError(null);
    setNotice(null);
    setResult(null);
    const file = e.target.files?.[0];
    if (!file) {
      setPending(null);
      return;
    }
    if (file.size > MAX_RESTORE_BYTES) {
      setPending(null);
      setError(`That file is ${Math.ceil(file.size / 1024)} KB; a backup may be at most ${MAX_RESTORE_BYTES / 1024} KB.`);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      setPending(null);
      setError("That file is not valid JSON, so it cannot be a backup.");
      return;
    }
    setPending({ summary: summarise(file.name, file.size, raw), raw });
  }

  async function restore(e: React.FormEvent) {
    e.preventDefault();
    const session = pending;
    if (!session) return;
    if (!password) {
      setError("Enter your current password - a restore can replace the credential, so it is required.");
      return;
    }
    if (!confirmed) {
      setError("Confirm that you understand what this restore replaces.");
      return;
    }

    setBusy("restore");
    setError(null);
    setNotice(null);
    try {
      const currentProof = await deriveProof(password, clientSalt, clientIterations);
      const res = await fetch("/api/superadmin/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ currentProof, backup: session.raw }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setError(messageOf(body, `The backup was not restored (${res.status}).`));
        return;
      }
      setResult({
        accountRestored: body.accountRestored === true,
        auditDaysRestored: typeof body.auditDaysRestored === "number" ? body.auditDaysRestored : 0,
        eventsRestored: typeof body.eventsRestored === "number" ? body.eventsRestored : 0,
        writeFailures: typeof body.writeFailures === "number" ? body.writeFailures : 0,
        exportedAt: typeof body.exportedAt === "string" ? body.exportedAt : null,
      });
      setPassword("");
      setConfirmed(false);
      setPending(null);
      if (fileInput.current) fileInput.current.value = "";
      setNotice("Restore applied. Every other session was signed out; this tab continues with a fresh one.");
      onRestored();
    } catch {
      setError("Key derivation failed in this browser. Reload and retry.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section id="backup" className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-white/10 dark:bg-[#161926]">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Create a backup</h2>
          <p className="mt-3 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
            Exports the Super Admin state: the account record (including the value your password is
            checked against) and the activity log. The site&apos;s own files are not copied here - they
            are a static export in git, and the repository is their backup.
          </p>
          <p className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            Guard the file like your password: anyone holding it can test password guesses offline
            against the stored verifier. Store it somewhere private, and delete it when you no longer
            need it.
          </p>

          <button
            type="button"
            onClick={() => void download()}
            disabled={busy !== null}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg bg-[#cc0000] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#9f0000] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {busy === "download" ? <Spinner /> : null}
            {busy === "download" ? "Preparing download…" : "Download backup"}
          </button>

          {saved ? (
            <div className="mt-4 rounded-xl border border-zinc-200 bg-zinc-50 p-4 dark:border-white/10 dark:bg-[#0e1016]">
              <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{saved.name}</p>
              <dl className="mt-2 space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
                <div className="flex justify-between gap-4"><dt>Size</dt><dd className="font-mono">{Math.ceil(saved.bytes / 1024)} KB</dd></div>
                <div className="flex justify-between gap-4"><dt>Exported</dt><dd>{saved.exportedAt ? formatTimeMs(Date.parse(saved.exportedAt)) : "unreadable"}</dd></div>
                <div className="flex justify-between gap-4"><dt>Activity days</dt><dd className="font-mono">{saved.days}</dd></div>
                <div className="flex justify-between gap-4"><dt>Events</dt><dd className="font-mono">{saved.events}</dd></div>
                <div className="flex justify-between gap-4"><dt>Account record</dt><dd>{saved.hasAccount ? "included" : "none in file"}</dd></div>
                <div className="flex justify-between gap-4">
                  <dt>Completeness</dt>
                  <dd>
                    {saved.truncated ? "newest events only" : "whole retained log"}
                    {saved.corruptDays > 0 ? ` · ${saved.corruptDays} unreadable day(s) skipped` : ""}
                  </dd>
                </div>
              </dl>
              {!saved.formatOk || saved.version !== 1 ? (
                <p className="mt-2 text-xs text-red-700 dark:text-red-300">
                  This file does not carry this build&apos;s backup header, so a restore of it would be refused.
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-white/10 dark:bg-[#161926]">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Restore a backup</h2>
          <p className="mt-3 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
            Writes a previously downloaded file back into the store. The server validates the whole
            file before anything is written, requires your current password, signs out every other
            session, and never deletes a log day the file does not mention. Days the file does
            mention go back to what the file held - restoring a snapshot means the log returns to
            the export point, and the restore itself is recorded afterwards.
          </p>

          <form onSubmit={restore} className="mt-4 space-y-3" noValidate>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Backup file</span>
              <input
                ref={fileInput}
                type="file"
                accept=".json,application/json"
                onChange={(e) => void pickFile(e)}
                className="block w-full text-sm text-zinc-600 file:mr-3 file:rounded-lg file:border file:border-zinc-300 file:bg-white file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-zinc-700 dark:text-zinc-300 dark:file:border-white/15 dark:file:bg-[#0e1016] dark:file:text-zinc-300"
              />
            </label>

            {pending ? (
              <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-xs text-zinc-600 dark:border-white/10 dark:bg-[#0e1016] dark:text-zinc-300">
                <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{pending.summary.name}</p>
                <dl className="mt-2 space-y-1">
                  <div className="flex justify-between gap-4"><dt>Format</dt><dd className="font-mono">{pending.summary.formatOk ? "irfanpdf-superadmin-backup" : "not this panel's format"}</dd></div>
                  <div className="flex justify-between gap-4"><dt>Version</dt><dd className="font-mono">{pending.summary.version ?? "missing"}</dd></div>
                  <div className="flex justify-between gap-4"><dt>Exported</dt><dd>{pending.summary.exportedAt ? formatTimeMs(Date.parse(pending.summary.exportedAt)) : "unreadable"}</dd></div>
                  <div className="flex justify-between gap-4"><dt>Days / events</dt><dd className="font-mono">{pending.summary.days} / {pending.summary.events}</dd></div>
                  <div className="flex justify-between gap-4"><dt>Account record</dt><dd>{pending.summary.hasAccount ? "in file - replacing the current one" : "none - the current one is kept"}</dd></div>
                </dl>
                <p className="mt-2 text-zinc-500 dark:text-zinc-400">
                  The server checks every field of this file again and refuses anything that does not
                  match; nothing is written until it passes and your password is verified.
                </p>
              </div>
            ) : null}

            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Current password</span>
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
              />
            </label>

            <label className="flex items-start gap-2 text-sm text-zinc-600 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-zinc-300 accent-[#cc0000]"
              />
              <span>
                I understand this replaces the account record and the activity log with what the file
                holds, and signs out every other session.
              </span>
            </label>

            <button
              type="submit"
              disabled={busy !== null || !pending}
              className="w-full rounded-lg border border-red-300 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300 dark:hover:bg-red-500/20"
            >
              {busy === "restore" ? "Verifying password and restoring…" : "Restore this file"}
            </button>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Pick a file first; the button stays disabled until there is one to restore.
            </p>
          </form>

          {result ? (
            <div
              role="status"
              className={`mt-4 rounded-lg border px-4 py-3 text-sm ${
                result.writeFailures > 0
                  ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
                  : "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
              }`}
            >
              <p className="font-medium">
                {result.writeFailures > 0 ? "Restore applied, with gaps" : "Restore applied."}
              </p>
              <ul className="mt-1 list-inside list-disc text-xs">
                <li>{result.accountRestored ? "Account record replaced from the file" : "Account record kept (the file had none)"}</li>
                <li>{result.auditDaysRestored} day(s), {result.eventsRestored} event(s) rewritten</li>
                {result.writeFailures > 0 ? <li>{result.writeFailures} day write(s) FAILED - those days still hold their previous contents</li> : null}
                {result.exportedAt ? <li>File was exported {formatTimeMs(Date.parse(result.exportedAt))}</li> : null}
              </ul>
            </div>
          ) : null}
        </div>
      </div>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          {error}
        </p>
      ) : null}
      {notice && !error ? (
        <p role="status" className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
          {notice}
        </p>
      ) : null}
    </section>
  );
}
