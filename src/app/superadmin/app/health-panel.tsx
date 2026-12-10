"use client";

/* The health panel (phase 2).
 *
 * It renders whatever GET /api/superadmin/health actually measured: latency
 * in milliseconds, the length of the configured secret, the state of the
 * setup token, the audit counters and the rate-limit scope. A check that
 * failed shows as failed - the panel has no code path that colours a red
 * check green, and "ok" is only ever the server's own status echoed back.
 */

import { useCallback, useEffect, useRef, useState } from "react";

interface Check {
  id: string;
  status: "ok" | "attention" | "fail";
  detail: string;
}

interface HealthResponse {
  ok: boolean;
  phase: number;
  generatedAt: string;
  checks: Check[];
  summary: { checks: number; failed: number; attention: number };
  counters: { auditWrites: number; auditFailures: number; auditCorrupt: number; rateLimitKeys: number };
}

const BADGE: Record<Check["status"], string> = {
  ok: "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  attention: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  fail: "border-red-300 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
};

const WORD: Record<Check["status"], string> = { ok: "OK", attention: "Attention", fail: "Failed" };

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-25" />
      <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function HealthPanel() {
  const [data, setData] = useState<HealthResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);

  useEffect(() => () => { mounted.current = false; }, []);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/superadmin/health");
      const body = (await res.json().catch(() => ({}))) as Partial<HealthResponse> & { message?: string };
      if (!res.ok) {
        if (mounted.current) {
          setError(typeof body.message === "string" ? body.message : `Health could not be read (${res.status}).`);
          setData(null);
        }
        return;
      }
      if (mounted.current) {
        setError(null);
        setData(body as HealthResponse);
      }
    } catch {
      if (mounted.current) {
        setError("The server could not be reached.");
        setData(null);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const checks = data?.checks ?? [];

  return (
    <section id="health" className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-white/10 dark:bg-[#161926]">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Health</h2>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="flex items-center gap-2 rounded-lg border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
        >
          {busy ? <Spinner /> : null}
          Re-run checks
        </button>
      </div>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          {error}
        </p>
      ) : null}

      {!error && !data ? (
        <p className="flex items-center gap-2 py-6 text-sm text-zinc-500 dark:text-zinc-400"><Spinner /> Running checks…</p>
      ) : null}

      {data ? (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-white/10 dark:bg-[#0e1016]">
              <p className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Checks passed</p>
              <p className="mt-1 text-lg font-semibold text-emerald-600 dark:text-emerald-400">
                {data.summary.checks - data.summary.failed - data.summary.attention} / {data.summary.checks}
              </p>
            </div>
            <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-white/10 dark:bg-[#0e1016]">
              <p className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Attention</p>
              <p className="mt-1 text-lg font-semibold text-amber-600 dark:text-amber-400">{data.summary.attention}</p>
            </div>
            <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 dark:border-white/10 dark:bg-[#0e1016]">
              <p className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Failed</p>
              <p className={`mt-1 text-lg font-semibold ${data.summary.failed > 0 ? "text-red-600 dark:text-red-400" : "text-zinc-900 dark:text-zinc-100"}`}>
                {data.summary.failed}
              </p>
            </div>
          </div>

          <ul className="space-y-2.5">
            {checks.map((check) => (
              <li key={check.id} className="flex flex-col gap-1.5 rounded-lg border border-zinc-100 px-3 py-2.5 sm:flex-row sm:items-start sm:gap-4 dark:border-white/5">
                <span className={`inline-flex w-fit shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium ${BADGE[check.status]}`}>
                  {WORD[check.status]}
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200">{check.id.replace(/_/g, " ")}</p>
                  <p className="mt-0.5 break-words text-sm text-zinc-600 dark:text-zinc-400">{check.detail}</p>
                </div>
              </li>
            ))}
          </ul>

          <p className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">
            Measured at {new Date(data.generatedAt).toLocaleString()} · phase {data.phase} ·{" "}
            {data.counters.auditWrites} audit write(s) and {data.counters.auditFailures} failure(s) in this isolate ·{" "}
            {data.counters.rateLimitKeys} rate-limit key(s) held in memory
          </p>
        </>
      ) : null}
    </section>
  );
}
