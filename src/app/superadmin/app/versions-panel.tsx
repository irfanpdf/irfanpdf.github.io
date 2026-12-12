"use client";

/* The versions & patches panel (phase 4).
 *
 * EVERY CONTROL HERE DOES WHAT IT SAYS
 *   - "Stage patch" uploads a real ZIP as multipart/form-data; the server
 *     parses it as a ZIP, hashes it with SHA-256 and stores the bytes, and
 *     the row that appears afterwards is the record the server wrote back.
 *   - "Download" fetches those bytes again and re-checks the checksum on
 *     the way out, saving exactly what the server sent.
 *   - "Make current" / "Roll back to previous version" move the version
 *     registry's pointer (POST /api/superadmin/version) and report the from
 *     and to values the server returned.
 *   - "Roll back the live site" calls the Cloudflare deployment rollback
 *     API through POST /api/superadmin/rollback, but ONLY when the project
 *     has been given the three variables that make it possible. Without them
 *     this panel shows the missing names as text - there is no button that
 *     would have done nothing.
 *
 * WHAT IS DISPLAYED FROM WHERE
 * The site's own version comes from src/data/site.ts (the same file every
 * public page reads, so this number cannot drift from the site's claims).
 * The commit/branch/URL are the CF_PAGES_* values Pages injected into this
 * deployment. The registry and patch rows come from the API. Nothing on
 * this screen is typed in by hand or defaulted to look complete.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { SITE } from "../../../data/site";

interface PatchMeta {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  entries: number;
  version: string;
  note?: string;
  uploadedAt: number;
  uploadedBy: string;
  stored: boolean;
}

interface RegistryEntry {
  version: string;
  patchId: string | null;
  at: number;
  by: string;
}

interface RegistryState {
  current: RegistryEntry | null;
  history: RegistryEntry[];
  updatedAt: number;
}

interface DeploymentFact {
  id: string;
  shortId: string;
  environment: string;
  createdOn: string;
  status: string;
  commit: string | null;
  url: string | null;
}

type DeployBlock =
  | { configured: false; missing: string[] }
  | {
      configured: true;
      reachable: boolean;
      error: string | null;
      current: DeploymentFact | null;
      previous: DeploymentFact | null;
      production: DeploymentFact[];
    };

interface VersionsData {
  runtime: { commit: string | null; branch: string | null; url: string | null };
  registry: RegistryState;
  patches: PatchMeta[];
  deploy: DeployBlock;
  limits: { maxPatchBytes: number; maxZipEntries: number; maxPatches: number; maxStoredPatches: number };
  generatedAt: string;
}

interface Props {
  csrfToken: string;
}

const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;

function formatTimeMs(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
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

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-white/10 dark:bg-[#161926]">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-zinc-100 py-2 last:border-0 dark:border-white/5">
      <span className="text-sm text-zinc-500 dark:text-zinc-400">{label}</span>
      <span className={`text-sm text-zinc-900 dark:text-zinc-100 ${mono ? "font-mono" : "text-right"}`}>{value}</span>
    </div>
  );
}

export function VersionsPanel({ csrfToken }: Props) {
  const [data, setData] = useState<VersionsData | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState("");
  const [note, setNote] = useState("");

  const [targetId, setTargetId] = useState<string>("");
  const [confirmed, setConfirmed] = useState(false);

  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/superadmin/versions");
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        if (mounted.current) setError(messageOf(body, `The version data could not be read (${res.status}).`));
        return;
      }
      const parsed = body as unknown as VersionsData;
      if (mounted.current) {
        setData(parsed);
        // Default the live-rollback target to the previous production
        // deployment - the one a rollback would actually choose.
        setTargetId((current) => {
          if (current) return current;
          return parsed.deploy.configured && parsed.deploy.previous ? parsed.deploy.previous.id : "";
        });
      }
    } catch {
      if (mounted.current) setError("The server could not be reached.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function fail(message: string) {
    if (mounted.current) {
      setError(message);
      setNotice(null);
    }
  }

  function succeed(message: string) {
    if (mounted.current) {
      setNotice(message);
      setError(null);
    }
  }

  async function stage(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !data) return;
    if (!file.name.toLowerCase().endsWith(".zip")) {
      fail("Choose a .zip file - the server checks that it really is a ZIP archive.");
      return;
    }
    if (file.size > data.limits.maxPatchBytes) {
      fail(
        `That file is ${(file.size / (1024 * 1024)).toFixed(1)} MB; a patch may be at most ` +
          `${data.limits.maxPatchBytes / (1024 * 1024)} MB.`,
      );
      return;
    }
    if (!VERSION_PATTERN.test(version.trim())) {
      fail("Give the patch a version label such as 1.8.1 (letters, digits, dot, plus, hyphen or underscore).");
      return;
    }

    setBusy("upload");
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("version", version.trim());
      if (note.trim()) form.append("note", note.trim());
      const res = await fetch("/api/superadmin/patch", {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
        body: form,
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        fail(messageOf(body, `The patch was not staged (${res.status}).`));
        return;
      }
      const record = (body.patch ?? {}) as Partial<PatchMeta>;
      const replaced = typeof body.replaced === "number" ? body.replaced : 0;
      succeed(
        `Staged ${record.name ?? file.name} as ${record.version ?? version.trim()} — ` +
          `${Math.ceil((record.bytes ?? file.size) / 1024)} KB, ${record.entries ?? 0} entries, ` +
          `SHA-256 ${(record.sha256 ?? "").slice(0, 12)}…` +
          (replaced > 0
            ? `; replaced ${replaced} earlier upload${replaced === 1 ? "" : "s"} of the same name`
            : ""),
      );
      setFile(null);
      setVersion("");
      setNote("");
      if (fileInput.current) fileInput.current.value = "";
      await refresh();
    } catch {
      fail("The upload could not be sent.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function download(patch: PatchMeta) {
    setBusy(`download:${patch.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/superadmin/patch?id=${encodeURIComponent(patch.id)}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        fail(messageOf(body, `The patch could not be downloaded (${res.status}).`));
        return;
      }
      const disposition = res.headers.get("content-disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const fileName = match?.[1] ?? patch.name;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      succeed(`Saved ${fileName} (${Math.ceil(blob.size / 1024)} KB, checksum re-verified on the server).`);
    } catch {
      fail("The patch could not be downloaded.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function versionCall(payload: Record<string, unknown>, successMessage: string) {
    setBusy("version");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/superadmin/version", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        fail(messageOf(body, `The version registry was not changed (${res.status}).`));
        return;
      }
      succeed(successMessage);
      await refresh();
    } catch {
      fail("The server could not be reached.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function apply(patch: PatchMeta) {
    await versionCall({ action: "apply", patchId: patch.id }, `${patch.version} is now the current version in the registry.`);
  }

  async function rollBackRegistry() {
    await versionCall({ action: "rollback" }, "The registry went back to the previous version.");
  }

  async function rollBackSite() {
    if (!confirmed) {
      fail("Confirm what this does before rolling the live site back.");
      return;
    }
    setBusy("site");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/superadmin/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(targetId ? { deploymentId: targetId } : {}),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        fail(messageOf(body, `The live site was not rolled back (${res.status}).`));
        return;
      }
      const from = (body.from ?? {}) as Partial<DeploymentFact>;
      const to = (body.to ?? {}) as Partial<DeploymentFact>;
      succeed(
        `Rolled the live site back: ${from.shortId ?? "?"} → ${to.shortId ?? "?"}` +
          `${to.commit ? `, commit ${to.commit.slice(0, 7)}` : ""}. Cloudflare created a new deployment for it.`,
      );
      setConfirmed(false);
      await refresh();
    } catch {
      fail("The server could not be reached.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  const registry = data?.registry ?? { current: null, history: [], updatedAt: 0 };
  const deploy = data?.deploy ?? null;
  const currentPatchId = registry.current?.patchId ?? null;

  return (
    <section id="versions" className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Site and deployment facts">
          <Row label="Site version (project files)" value={`${SITE.version} · released ${SITE.releaseDate}`} />
          <Row
            label="Registry current version"
            value={registry.current ? registry.current.version : "none applied yet"}
          />
          <Row
            label="Deployed commit"
            value={data?.runtime.commit ? data.runtime.commit.slice(0, 10) : "not provided by this runtime"}
            mono
          />
          <Row label="Branch" value={data?.runtime.branch ?? "not provided by this runtime"} mono />
          <Row label="Deployment URL" value={data?.runtime.url ?? "not provided by this runtime"} mono />
          {deploy && deploy.configured && deploy.reachable && deploy.current ? (
            <Row
              label="Live production deployment"
              value={`${deploy.current.shortId}${deploy.current.commit ? ` · ${deploy.current.commit.slice(0, 7)}` : ""}`}
              mono
            />
          ) : null}
          <Row
            label="Read at"
            value={data ? formatTimeMs(Date.parse(data.generatedAt)) : "loading…"}
          />
          <p className="mt-3 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
            The site version is read from <code>src/data/site.ts</code> - the same file every public page uses, so
            this panel cannot claim a version the site does not ship. The commit and branch are the values Cloudflare
            injected into this deployment.
          </p>
        </Card>

        <Card title="Stage a patch">
          <p className="mt-3 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
            Uploads a ZIP, checks that it really is one (its central directory is walked, nothing is unzipped),
            hashes it with SHA-256 and stores the bytes in KV so it can be downloaded again from this panel.
          </p>
          <form onSubmit={(e) => void stage(e)} className="mt-4 space-y-3" noValidate>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Patch file (.zip)</span>
              <input
                ref={fileInput}
                type="file"
                accept=".zip,application/zip"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="block w-full text-sm text-zinc-600 file:mr-3 file:rounded-lg file:border file:border-zinc-300 file:bg-white file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-zinc-700 dark:text-zinc-300 dark:file:border-white/15 dark:file:bg-[#0e1016] dark:file:text-zinc-300"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Version label</span>
              <input
                type="text"
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                placeholder="1.8.1"
                maxLength={32}
                className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Note (optional)</span>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="what this patch changes"
                maxLength={200}
                className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
              />
            </label>
            <button
              type="submit"
              disabled={busy !== null || !file}
              className="w-full rounded-lg bg-[#cc0000] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#9f0000] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy === "upload" ? "Hashing and storing…" : "Stage patch"}
            </button>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Up to {data ? (data.limits.maxPatchBytes / (1024 * 1024)).toFixed(0) : 2} MB and{" "}
              {data ? data.limits.maxZipEntries.toLocaleString() : "2,000"} files inside the archive; the newest{" "}
              {data ? data.limits.maxStoredPatches : 6} patches keep their bytes. Re-uploading a file name
              replaces that file&apos;s earlier row; an upload never rewrites the version the registry points at.
            </p>
          </form>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Staged patches">
          {data && data.patches.length === 0 ? (
            <p className="mt-3 text-sm text-zinc-500 dark:text-zinc-400">
              Nothing staged yet. The first patch you stage appears here with its checksum and entry count.
            </p>
          ) : null}

          <ul className="mt-3 space-y-3">
            {(data?.patches ?? []).map((patch) => {
              const isCurrent = currentPatchId === patch.id;
              return (
                <li key={patch.id} className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 dark:border-white/10 dark:bg-[#0e1016]">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-mono text-sm font-medium text-zinc-900 dark:text-zinc-100">{patch.name}</p>
                    <span className="rounded-md border border-zinc-300 px-2 py-0.5 text-xs font-semibold text-zinc-700 dark:border-white/15 dark:text-zinc-300">
                      {patch.version}
                      {isCurrent ? " · current" : ""}
                    </span>
                  </div>
                  <dl className="mt-2 space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
                    <div className="flex justify-between gap-4">
                      <dt>Size / entries</dt>
                      <dd className="font-mono">{Math.ceil(patch.bytes / 1024)} KB · {patch.entries}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>SHA-256</dt>
                      <dd className="font-mono">{patch.sha256.slice(0, 16)}…</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Staged</dt>
                      <dd>
                        {formatTimeMs(patch.uploadedAt)} by {patch.uploadedBy}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Bytes</dt>
                      <dd className={patch.stored ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}>
                        {patch.stored ? "stored, downloadable" : "released — metadata only"}
                      </dd>
                    </div>
                    {patch.note ? (
                      <div className="flex justify-between gap-4">
                        <dt>Note</dt>
                        <dd className="text-right">{patch.note}</dd>
                      </div>
                    ) : null}
                  </dl>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => void download(patch)}
                      disabled={busy !== null || !patch.stored}
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-semibold text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
                    >
                      {busy === `download:${patch.id}` ? "Downloading…" : "Download"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void apply(patch)}
                      disabled={busy !== null || isCurrent}
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-semibold text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
                    >
                      {busy === "version" ? "Saving…" : isCurrent ? "Current version" : "Make current"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>

        <Card title="Version history">
          <p className="mt-3 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
            The registry records which staged patch is current and what it replaced. It does not publish anything:
            the site itself deploys by pushing to git.
          </p>

          <div className="mt-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4 dark:border-white/10 dark:bg-[#0e1016]">
            <p className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Current</p>
            <p className="mt-1 text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              {registry.current ? registry.current.version : "none applied yet"}
            </p>
            {registry.current ? (
              <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                set {formatTimeMs(registry.current.at)} by {registry.current.by}
              </p>
            ) : null}
          </div>

          {registry.history.length > 0 ? (
            <>
              <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto pr-1">
                {registry.history.map((entry, i) => (
                  <li
                    key={`${entry.version}-${entry.at}-${i}`}
                    className="flex items-baseline justify-between gap-3 border-b border-zinc-100 pb-2 text-sm last:border-0 dark:border-white/5"
                  >
                    <span className="font-mono text-zinc-900 dark:text-zinc-100">{entry.version}</span>
                    <span className="text-xs text-zinc-500 dark:text-zinc-400">
                      {formatTimeMs(entry.at)} · {entry.by}
                    </span>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                onClick={() => void rollBackRegistry()}
                disabled={busy !== null}
                className="mt-4 w-full rounded-lg border border-zinc-300 px-4 py-2.5 text-sm font-semibold text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
              >
                {busy === "version" ? "Rolling back…" : `Roll back to ${registry.history[0].version}`}
              </button>
            </>
          ) : (
            <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
              No earlier version yet: apply a staged patch and it will be recorded here as the one it replaced.
            </p>
          )}
        </Card>
      </div>

      <Card title="Roll back the live site">
        {deploy && !deploy.configured ? (
          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm leading-relaxed text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            <p className="font-medium">Not configured — and deliberately showing no button.</p>
            <p className="mt-1">
              Rolling the live site back to an earlier Cloudflare deployment needs these three variables on this
              Pages project (Settings → Variables and Secrets):{" "}
              <code className="font-mono">{(deploy.missing ?? []).join(", ")}</code>. Until they exist, this panel
              offers nothing to click rather than a control that could not work. The site keeps deploying normally
              by pushing to git.
            </p>
          </div>
        ) : null}

        {deploy && deploy.configured && !deploy.reachable ? (
          <div className="mt-3 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm leading-relaxed text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
            <p className="font-medium">Configured, but Cloudflare could not be reached.</p>
            <p className="mt-1">{deploy.error ?? "The API returned no usable answer."}</p>
          </div>
        ) : null}

        {deploy && deploy.configured && deploy.reachable ? (
          <div className="mt-3 space-y-3">
            <dl className="space-y-1 text-sm">
              <div className="flex items-baseline justify-between gap-4 border-b border-zinc-100 py-2 dark:border-white/5">
                <dt className="text-zinc-500 dark:text-zinc-400">Live now</dt>
                <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                  {deploy.current ? `${deploy.current.shortId}${deploy.current.commit ? ` · ${deploy.current.commit.slice(0, 7)}` : ""}` : "no successful production deployment"}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4 border-b border-zinc-100 py-2 dark:border-white/5">
                <dt className="text-zinc-500 dark:text-zinc-400">Successful production deployments</dt>
                <dd className="font-mono text-zinc-900 dark:text-zinc-100">{deploy.production.length}</dd>
              </div>
            </dl>

            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Roll production back to
              </span>
              <select
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
              >
                <option value="">the previous production deployment</option>
                {deploy.production.map((d) => (
                  <option key={d.id} value={d.id} disabled={deploy.current?.id === d.id}>
                    {d.shortId}
                    {d.commit ? ` · ${d.commit.slice(0, 7)}` : ""}
                    {d.createdOn ? ` · ${formatTimeMs(Date.parse(d.createdOn))}` : ""}
                    {deploy.current?.id === d.id ? " (live now)" : ""}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-start gap-2 text-sm text-zinc-600 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-zinc-300 accent-[#cc0000]"
              />
              <span>
                I understand this re-points the live site at that deployment&apos;s already-built files. The
                repository is untouched and the next push to main deploys again on top of it.
              </span>
            </label>

            <button
              type="button"
              onClick={() => void rollBackSite()}
              disabled={busy !== null || !confirmed}
              className="w-full rounded-lg border border-red-300 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300 dark:hover:bg-red-500/20"
            >
              {busy === "site"
                ? "Asking Cloudflare…"
                : targetId
                  ? `Roll back the live site to ${deploy.production.find((d) => d.id === targetId)?.shortId ?? "that deployment"}`
                  : "Roll back the live site to the previous deployment"}
            </button>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Each rollback is rate-limited to 3 per 15 minutes per address and recorded in the activity log, whether
              Cloudflare accepts it or refuses it.
            </p>
          </div>
        ) : null}

        {deploy && deploy.configured && deploy.reachable && deploy.production.length < 2 ? (
          <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
            There is only one successful production deployment, so there is nothing earlier to return to.
          </p>
        ) : null}
      </Card>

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
