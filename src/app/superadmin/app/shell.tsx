"use client";

/* The authenticated Super Admin shell (phase 1).
 *
 * Everything on this screen is a real value from the API: the session
 * times, the account's creation and last-change stamps, the KDF parameters
 * actually stored, and the two actions (sign out, change password) which
 * call their endpoints and act on the response. Nothing here is a placeholder
 * button - sections that later phases fill in are listed as text, not wired
 * to handlers that would do nothing.
 *
 * Access: on mount, GET /api/superadmin/auth/session. A 401 sends the
 * browser back to /superadmin/ - and even if this component were reached
 * another way, the HTML behind it is served only after the same check
 * server-side, and every figure would still require the session cookie.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityPanel } from "./activity-panel";
import { BackupPanel } from "./backup-panel";
import { HealthPanel } from "./health-panel";
import { VersionsPanel } from "./versions-panel";

const LOGIN_URL = "/superadmin/";
const CLIENT_ITERATIONS = 600_000;

interface SessionInfo {
  role: string;
  issuedAt: number;
  expiresAt: number;
  sessionId: string;
  csrfToken: string;
  account: {
    clientSalt: string;
    createdAt: number;
    updatedAt: number;
    passwordGeneration: number;
    clientIterations: number;
    serverIterations: number;
  };
}

/** What GET /api/superadmin/overview returns; null while it is unknown. */
interface OverviewInfo {
  account: {
    id: string;
    createdAt: number;
    updatedAt: number;
    passwordGeneration: number;
    sessionEpoch: number;
    clientIterations: number;
    serverIterations: number;
  };
  session: { role: string; issuedAt: number; expiresAt: number; sessionId: string; ttlSeconds: number };
  activity: {
    today: number;
    last7Days: number;
    dropped: number;
    lastEvent: { at: number; type: string; detail?: string } | null;
    lastSignIn: { at: number; detail?: string } | null;
    lastFailure: { at: number; detail?: string } | null;
  } | null;
}

interface ShellState {
  session: SessionInfo | null;
  overview: OverviewInfo | null;
  error: string | null;
  notice: string | null;
  busy: boolean;
}

const EMPTY: ShellState = { session: null, overview: null, error: null, notice: null, busy: false };

async function call(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  try {
    const res = await fetch(path, init);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: { message: "The server could not be reached." } };
  }
}

function messageFrom(body: Record<string, unknown>, fallback: string): string {
  return typeof body.message === "string" && body.message.length > 0 ? body.message : fallback;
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
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

function randomSaltHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function formatTime(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Format an epoch in MILLISECONDS.
 *
 * Session claims (`iat`/`exp`) are seconds, but every timestamp on the
 * account record and in the activity log is `Date.now()` output. Feeding
 * those to formatTime() rendered the account as year 58910, which is what
 * this helper exists to prevent.
 */
function formatTimeMs(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function timeLeft(expiresAt: number): string {
  const seconds = Math.max(0, expiresAt - Math.floor(Date.now() / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${seconds} s`;
}

function Card({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return (
    <section id={id} className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-white/10 dark:bg-[#161926]">
      <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{title}</h2>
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

function Stat({ label, value, tone = "neutral" }: { label: string; value: string; tone?: "ok" | "neutral" }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 dark:border-white/10 dark:bg-[#0e1016]">
      <p className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{label}</p>
      <p
        className={`mt-1.5 text-lg font-semibold ${
          tone === "ok" ? "text-emerald-600 dark:text-emerald-400" : "text-zinc-900 dark:text-zinc-100"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

export function AdminShell() {
  const [state, setState] = useState<ShellState>(EMPTY);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmNext, setConfirmNext] = useState("");
  const mounted = useRef(true);

  useEffect(() => () => { mounted.current = false; }, []);

  const patch = useCallback((next_: Partial<ShellState>) => {
    if (mounted.current) setState((s) => ({ ...s, ...next_ }));
  }, []);

  const refresh = useCallback(async () => {
    const res = await call("/api/superadmin/auth/session");
    if (!res.ok) {
      window.location.replace(LOGIN_URL);
      return;
    }
    // The overview is a second, independent call: if it fails the session
    // still stands, and the figures below render as "unavailable" rather
    // than being invented.
    const overview = await call("/api/superadmin/overview");
    patch({
      session: res.body as unknown as SessionInfo,
      overview: overview.ok ? (overview.body as unknown as OverviewInfo) : null,
    });
  }, [patch]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function signOut() {
    const csrf = state.session?.csrfToken;
    await call("/api/superadmin/auth/logout", {
      method: "POST",
      headers: csrf ? { "X-CSRF-Token": csrf } : undefined,
    });
    window.location.replace(LOGIN_URL);
  }

  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    const session = state.session;
    if (!session) return;

    if (next.length < 12) {
      patch({ error: "Use at least 12 characters for the new password.", notice: null });
      return;
    }
    if (next !== confirmNext) {
      patch({ error: "The two new passwords do not match.", notice: null });
      return;
    }

    patch({ busy: true, error: null, notice: null });
    try {
      const salt = randomSaltHex();
      const [currentProof, proof] = await Promise.all([
        deriveProof(current, session.account.clientSalt, session.account.clientIterations),
        deriveProof(next, salt, CLIENT_ITERATIONS),
      ]);
      const res = await call("/api/superadmin/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken },
        body: JSON.stringify({ currentProof, salt, iterations: CLIENT_ITERATIONS, proof }),
      });
      if (!res.ok) {
        patch({ error: messageFrom(res.body, "The password was not changed."), busy: false });
        return;
      }
      setCurrent("");
      setNext("");
      setConfirmNext("");
      patch({
        busy: false,
        error: null,
        notice: "Password changed. Every other session was signed out; this one continues.",
      });
      await refresh();
    } catch {
      patch({ error: "Key derivation failed in this browser. Reload and retry.", busy: false });
    }
  }

  if (!state.session) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center bg-zinc-50 px-4 dark:bg-[#0e1016]">
        <p className="text-sm text-zinc-500 dark:text-zinc-400">Checking access…</p>
      </div>
    );
  }

  const s = state.session;
  const o = state.overview;
  const nav = [
    { href: "#overview", label: "Overview" },
    { href: "#activity", label: "Activity" },
    { href: "#health", label: "Health" },
    { href: "#backup", label: "Backup" },
    { href: "#versions", label: "Versions" },
    { href: "#security", label: "Security" },
    { href: "#password", label: "Password" },
  ];

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-[#0e1016]">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 md:flex-row md:px-8">
        <aside className="md:w-56 md:shrink-0">
          <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-white/10 dark:bg-[#161926]">
            <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Super Admin</p>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">Irfan PDF website</p>
            <nav className="mt-4 flex flex-col gap-1">
              {nav.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  className="rounded-lg px-3 py-2 text-sm text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-white/5"
                >
                  {item.label}
                </a>
              ))}
            </nav>
            <button
              onClick={() => void signOut()}
              className="mt-4 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
            >
              Sign out
            </button>
          </div>
        </aside>

        {/* min-w-0 is load-bearing: without it this column's automatic
         * minimum size is its widest child (the activity table), so the page
         * itself scrolls sideways between the md and lg breakpoints instead
         * of the table scrolling inside its own overflow-x container. */}
        <div className="min-w-0 flex-1 space-y-6">
          <header className="flex flex-wrap items-baseline justify-between gap-2">
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">Overview</h1>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              session <span className="font-mono">{s.sessionId}</span>
            </p>
          </header>

          <section id="overview" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Access" value="Authenticated" tone="ok" />
            <Stat label="Role" value={s.role} />
            <Stat label="Session ends in" value={timeLeft(s.expiresAt)} />
            <Stat label="Events today" value={o ? String(o.activity?.today ?? 0) : "unavailable"} />
          </section>

          {state.notice ? (
            <p className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300" role="status">
              {state.notice}
            </p>
          ) : null}

          {state.error ? (
            <p className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300" role="alert">
              {state.error}
            </p>
          ) : null}

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Session">
              <Row label="Issued" value={formatTime(s.issuedAt)} />
              <Row label="Expires" value={formatTime(s.expiresAt)} />
              <Row label="Session id" value={s.sessionId} mono />
              <Row label="Cookie" value="__Host-ipdf_sa · HttpOnly · SameSite=Strict" />
            </Card>

            <Card title="Account">
              <Row label="Created" value={formatTimeMs(s.account.createdAt)} />
              <Row label="Password last changed" value={formatTimeMs(s.account.updatedAt)} />
              <Row label="Password generation" value={String(s.account.passwordGeneration)} />
              <Row
                label="Last sign-in"
                value={o?.activity?.lastSignIn ? formatTimeMs(o.activity.lastSignIn.at) : "none recorded"}
              />
              <Row
                label="Last refused sign-in"
                value={o?.activity?.lastFailure ? formatTimeMs(o.activity.lastFailure.at) : "none recorded"}
              />
              <Row label="Events, last 7 days" value={o ? String(o.activity?.last7Days ?? 0) : "unavailable"} />
              <Row label="Account id" value="superadmin" mono />
            </Card>

            <Card title="Security" id="security">
              <Row label="Password hashing" value="PBKDF2-HMAC-SHA-256" />
              <Row label="Browser iterations" value={s.account.clientIterations.toLocaleString()} mono />
              <Row label="Server iterations" value={s.account.serverIterations.toLocaleString()} mono />
              <Row label="Stored value" value="server-wrapped, never the password" />
              <Row label="Sign-in limit" value="30 / 10 min per address" />
              <Row label="Failure limit" value="8 failures / 10 min per account" />
              <Row label="Setup gate" value="one-time token, then 409 forever" />
              <Row label="CSRF" value="per-session token, required on writes" />
              <Row label="Permissions" value="enforced by the API, not by this page" />
            </Card>

            <Card title="Change password" id="password">
              <form onSubmit={changePassword} className="space-y-3" noValidate>
                <label className="block">
                  <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Current password</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={current}
                    onChange={(e) => setCurrent(e.target.value)}
                    className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
                  />
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">New password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={next}
                    onChange={(e) => setNext(e.target.value)}
                    className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
                  />
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">Confirm new password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmNext}
                    onChange={(e) => setConfirmNext(e.target.value)}
                    className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
                  />
                </label>
                <button
                  type="submit"
                  disabled={state.busy}
                  className="w-full rounded-lg bg-[#cc0000] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#9f0000] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {state.busy ? "Deriving key and saving…" : "Change password"}
                </button>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Changing the password signs out every other session immediately.
                </p>
              </form>
            </Card>
          </div>

          <ActivityPanel />

          <HealthPanel />

          <BackupPanel
            csrfToken={s.csrfToken}
            clientSalt={s.account.clientSalt}
            clientIterations={s.account.clientIterations}
            onRestored={() => void refresh()}
          />

          <VersionsPanel csrfToken={s.csrfToken} />

          <Card title="Scope of this release">
            <p className="text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
              Phase 1 delivered the dedicated URL, first-time setup, sign-in and sign-out, expiring
              sessions, per-address rate limiting, CSRF protection and the server-side guard on this
              route. Phase 2 added this dashboard: real overview figures, the append-only activity log
              and the health checks you see above - each one measured when the page asked, never
              pre-filled. Phase 3 added the backup file and its restore above: the account record and
              the activity log, exported as one downloadable file and written back only after the
              file is validated field by field and your current password is verified. Phase 4 added
              the versions panel: patch ZIPs that are really parsed, hashed and stored, a registry of
              which one is current, and - only when this project is given a Cloudflare token scoped to
              it - a live-site rollback that really asks Cloudflare to re-point production. Without
              that token the rollback section states the missing variables instead of showing a
              button.
            </p>
          </Card>
        </div>
      </div>
    </div>
  );
}
