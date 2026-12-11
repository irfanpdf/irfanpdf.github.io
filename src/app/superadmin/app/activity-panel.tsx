"use client";

/* The activity log panel (phase 2).
 *
 * Every row here came from GET /api/superadmin/audit, which is read-only by
 * construction - see functions/api/superadmin/audit.ts. That is why this
 * panel has no edit, no delete and no "clear log" control: the endpoint does
 * not exist, so a button claiming to do it would be a lie. The filter and
 * the range selector are real: each one changes the query string and the
 * server answers with the matching events.
 */

import { useCallback, useEffect, useRef, useState } from "react";

interface AuditEvent {
  id: string;
  at: number;
  type: string;
  actor: string;
  ip: string;
  detail?: string;
  suppressed?: number;
}

interface AuditResponse {
  events: AuditEvent[];
  total: number;
  dropped: number;
  truncated: boolean;
  types: string[];
  readOnly: boolean;
}

const RANGES = [
  { days: 1, label: "Today" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
];

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Human label for an event type, kept in step with the API's own list. */
function labelFor(type: string): string {
  return type.replace(/_/g, " ");
}

const TONE: Record<string, string> = {
  login_success: "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  setup: "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  login_failure: "border-red-300 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
  login_rate_limited: "border-red-300 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
  access_denied: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  password_change: "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  backup_created: "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  restore_applied: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  patch_uploaded: "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  patch_downloaded: "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  version_changed: "border-violet-300 bg-violet-50 text-violet-800 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-300",
  deployment_rolled_back: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  deployment_rollback_failed: "border-red-300 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
  logout: "border-zinc-300 bg-zinc-50 text-zinc-700 dark:border-white/15 dark:bg-white/5 dark:text-zinc-300",
};

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-25" />
      <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function ActivityPanel() {
  const [data, setData] = useState<AuditResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [days, setDays] = useState(7);
  const [type, setType] = useState("");
  const mounted = useRef(true);

  useEffect(() => () => { mounted.current = false; }, []);

  const load = useCallback(async (nextDays: number, nextType: string) => {
    setBusy(true);
    const query = new URLSearchParams({ days: String(nextDays), limit: "100" });
    if (nextType) query.set("type", nextType);
    try {
      const res = await fetch(`/api/superadmin/audit?${query.toString()}`);
      const body = (await res.json().catch(() => ({}))) as Partial<AuditResponse> & { message?: string };
      if (!res.ok) {
        if (mounted.current) {
          setError(typeof body.message === "string" ? body.message : `The log could not be read (${res.status}).`);
          setData(null);
        }
        return;
      }
      if (mounted.current) {
        setError(null);
        setData(body as AuditResponse);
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
    void load(days, type);
  }, [load, days, type]);

  const events = data?.events ?? [];
  const types = data?.types ?? [];

  return (
    <section id="activity" className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-white/10 dark:bg-[#161926]">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Activity log</h2>
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="audit-range">Time range</label>
          <select
            id="audit-range"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-700 outline-none focus:border-[#cc0000] dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-300"
          >
            {RANGES.map((r) => (
              <option key={r.days} value={r.days}>{r.label}</option>
            ))}
          </select>
          <label className="sr-only" htmlFor="audit-type">Event type</label>
          <select
            id="audit-type"
            value={type}
            onChange={(e) => setType(e.target.value)}
            className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-700 outline-none focus:border-[#cc0000] dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-300"
          >
            <option value="">All events</option>
            {types.map((t) => (
              <option key={t} value={t}>{labelFor(t)}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void load(days, type)}
            disabled={busy}
            className="flex items-center gap-2 rounded-lg border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
          >
            {busy ? <Spinner /> : null}
            Refresh
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          {error}
        </p>
      ) : null}

      {!error && !data ? (
        <p className="flex items-center gap-2 py-6 text-sm text-zinc-500 dark:text-zinc-400"><Spinner /> Reading the log…</p>
      ) : null}

      {data && events.length === 0 && !error ? (
        <p className="py-6 text-sm text-zinc-500 dark:text-zinc-400">
          No events of this kind in the selected range.
        </p>
      ) : null}

      {data && events.length > 0 ? (
        <>
          <div className="-mx-5 overflow-x-auto px-5">
            <table className="w-full min-w-[46rem] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs uppercase tracking-wide text-zinc-500 dark:border-white/10 dark:text-zinc-400">
                  <th scope="col" className="py-2 pr-4 font-medium">When</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Event</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Actor</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Address</th>
                  <th scope="col" className="py-2 font-medium">Detail</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.id} className="border-b border-zinc-100 align-top last:border-0 dark:border-white/5">
                    <td className="whitespace-nowrap py-2.5 pr-4 text-zinc-600 dark:text-zinc-300">{formatTime(event.at)}</td>
                    <td className="py-2.5 pr-4">
                      <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${TONE[event.type] ?? TONE.logout}`}>
                        {labelFor(event.type)}
                      </span>
                      {event.suppressed ? (
                        <span
                          className="ml-1.5 text-xs text-zinc-500 dark:text-zinc-400"
                          title="Identical events folded into this entry to stay inside KV's daily write budget"
                        >
                          +{event.suppressed} coalesced
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2.5 pr-4 text-zinc-600 dark:text-zinc-300">{event.actor}</td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-zinc-600 dark:text-zinc-300">{event.ip}</td>
                    <td className="py-2.5 text-zinc-600 dark:text-zinc-300">{event.detail ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
            Showing {events.length} of {data.total} event(s) · {data.dropped} dropped at the daily cap ·{" "}
            {data.truncated ? "narrow the range to see the rest" : "nothing withheld"} · written by the server, not editable from here
          </p>
        </>
      ) : null}
    </section>
  );
}
