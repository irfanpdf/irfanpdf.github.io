"use client";

/* Sign-in and first-time setup for /superadmin.
 *
 * The password is turned into a proof here, in the browser, and only the
 * proof is sent: PBKDF2-HMAC-SHA-256 with 600,000 iterations, which takes
 * roughly half a second and is what makes a stolen account record expensive
 * to attack. The server wraps that proof once more before storing it, so
 * nothing on the wire ever equals anything on disk.
 *
 * CSP note: this file ships as a normal Next.js chunk (script-src 'self'),
 * fetches only same-origin endpoints (connect-src 'self'), and sets no
 * inline styles beyond the style attribute the policy already allows.
 */

import { useCallback, useEffect, useRef, useState } from "react";

const CLIENT_ITERATIONS = 600_000;
const APP_URL = "/superadmin/app/";

type Mode = "loading" | "setup" | "login" | "unavailable";

interface Challenge {
  setupRequired?: boolean;
  clientSalt?: string;
  clientIterations?: number;
}

interface PanelState {
  mode: Mode;
  challenge: Challenge | null;
  notice: string | null;
  error: string | null;
  busy: boolean;
  busyLabel: string | null;
}

const INITIAL: PanelState = {
  mode: "loading",
  challenge: null,
  notice: null,
  error: null,
  busy: false,
  busyLabel: null,
};

/** hex string -> bytes, without assuming the input is well formed. */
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

/** K = PBKDF2-SHA-256(password, salt, iterations). Runs in this browser. */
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

/** Read an endpoint's JSON, normalising every failure into a human message. */
async function call(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  try {
    const res = await fetch(path, init);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, body };
  } catch {
    return { ok: false, status: 0, body: { message: "The server could not be reached. Check the connection and retry." } };
  }
}

function messageFrom(body: Record<string, unknown>, fallback: string): string {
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

function Field({
  id,
  label,
  type,
  value,
  onChange,
  autoComplete,
  hint,
}: {
  id: string;
  label: string;
  type: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete?: string;
  hint?: string;
}) {
  return (
    <label htmlFor={id} className="block">
      <span className="mb-1.5 block text-sm font-medium text-zinc-700 dark:text-zinc-300">{label}</span>
      <input
        id={id}
        type={type}
        value={value}
        autoComplete={autoComplete}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-zinc-900 outline-none transition focus:border-[#cc0000] focus:ring-2 focus:ring-[#cc0000]/25 dark:border-white/15 dark:bg-[#0e1016] dark:text-zinc-100"
      />
      {hint ? <span className="mt-1.5 block text-xs text-zinc-500 dark:text-zinc-400">{hint}</span> : null}
    </label>
  );
}

export function AuthPanel() {
  const [state, setState] = useState<PanelState>(INITIAL);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const mounted = useRef(true);

  useEffect(() => () => { mounted.current = false; }, []);

  const patch = useCallback((next: Partial<PanelState>) => {
    if (mounted.current) setState((s) => ({ ...s, ...next }));
  }, []);

  /* Boot: already signed in? -> straight to the panel. Otherwise ask for the
   * derivation parameters (or discover that setup has not run yet).
   *
   * If the challenge itself fails there is no clientSalt to derive against,
   * so the sign-in form could never work. Rather than render a button that
   * would only ever answer with an error, the panel switches to an
   * "unavailable" state that repeats the server's own message and offers a
   * retry - the form comes back the moment the endpoint answers. */
  const boot = useCallback(async () => {
    patch({ mode: "loading", error: null, notice: null });
    const session = await call("/api/superadmin/auth/session");
    if (session.ok) {
      window.location.replace(APP_URL);
      return;
    }
    const challenge = await call("/api/superadmin/auth/challenge");
    if (!challenge.ok) {
      patch({ mode: "unavailable", error: messageFrom(challenge.body, "The panel is not available yet.") });
      return;
    }
    const body = challenge.body;
    patch({
      mode: body.setupRequired === true ? "setup" : "login",
      challenge: {
        setupRequired: body.setupRequired === true,
        clientSalt: typeof body.clientSalt === "string" ? body.clientSalt : undefined,
        clientIterations: typeof body.clientIterations === "number" ? body.clientIterations : undefined,
      },
    });
  }, [patch]);

  useEffect(() => {
    void boot();
  }, [boot]);

  const busy = (label: string) => patch({ busy: true, busyLabel: label, error: null, notice: null });
  const idle = () => patch({ busy: false, busyLabel: null });

  async function submitSetup(e: React.FormEvent) {
    e.preventDefault();
    if (password.length < 12) {
      patch({ error: "Use at least 12 characters for the password." });
      return;
    }
    if (password !== confirm) {
      patch({ error: "The two passwords do not match." });
      return;
    }
    if (setupToken.trim().length < 16) {
      patch({ error: "Enter the setup token from your Pages environment variables (at least 16 characters)." });
      return;
    }

    busy("Deriving the key in this browser…");
    try {
      const salt = randomSaltHex();
      const proof = await deriveProof(password, salt, CLIENT_ITERATIONS);
      const res = await call("/api/superadmin/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setupToken: setupToken.trim(), salt, iterations: CLIENT_ITERATIONS, proof }),
      });
      if (!res.ok) {
        patch({ error: messageFrom(res.body, "Setup failed. Nothing was created.") });
        idle();
        return;
      }
      setPassword("");
      setConfirm("");
      setSetupToken("");
      patch({
        mode: "login",
        challenge: { setupRequired: false, clientSalt: salt, clientIterations: CLIENT_ITERATIONS },
        notice: "Super Admin account created. Sign in with the password you just set.",
        error: null,
      });
      idle();
    } catch {
      patch({ error: "Key derivation failed in this browser. Reload the page and retry." });
      idle();
    }
  }

  async function submitLogin(e: React.FormEvent) {
    e.preventDefault();
    const challenge = state.challenge;
    if (!challenge?.clientSalt) {
      patch({ error: "The sign-in parameters are missing. Reload the page." });
      return;
    }
    if (password.length === 0) {
      patch({ error: "Enter the password." });
      return;
    }

    busy("Deriving the key in this browser…");
    try {
      const iterations = challenge.clientIterations ?? CLIENT_ITERATIONS;
      const proof = await deriveProof(password, challenge.clientSalt, iterations);
      const res = await call("/api/superadmin/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proof }),
      });
      if (!res.ok) {
        patch({ error: messageFrom(res.body, "The password is incorrect.") });
        idle();
        return;
      }
      setPassword("");
      patch({ notice: "Signed in. Opening the panel…", error: null });
      window.location.assign(APP_URL);
    } catch {
      patch({ error: "Key derivation failed in this browser. Reload the page and retry." });
      idle();
    }
  }

  const isSetup = state.mode === "setup";

  return (
    // The root layout already provides <main id="main">, so this page must not
    // nest a second one (only one <main> is valid per document).
    <div className="flex min-h-[70vh] items-center justify-center bg-zinc-50 px-4 py-16 dark:bg-[#0e1016]">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-[#cc0000] text-white shadow-lg shadow-[#cc0000]/25">
            <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="4" y="10" width="16" height="11" rx="2" />
              <path d="M8 10V7a4 4 0 0 1 8 0v3" strokeLinecap="round" />
            </svg>
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
            Irfan PDF · Super Admin
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            {isSetup ? "First-time setup" : "Restricted area"}
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 bg-white p-6 shadow-xl shadow-zinc-900/5 dark:border-white/10 dark:bg-[#161926] dark:shadow-black/40">
          {state.mode === "loading" ? (
            <p className="flex items-center justify-center gap-2 py-8 text-sm text-zinc-500 dark:text-zinc-400">
              <Spinner /> Checking sign-in state…
            </p>
          ) : state.mode === "unavailable" ? (
            <div className="space-y-4 py-2">
              <p
                role="alert"
                className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
              >
                {state.error}
              </p>
              <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                The sign-in form is hidden on purpose: the server did not answer with the
                parameters needed to derive a key, so signing in could not succeed. Nothing
                is being sent anywhere until it does.
              </p>
              <button
                type="button"
                onClick={() => void boot()}
                disabled={state.busy}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-300 px-4 py-2.5 text-sm font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/5"
              >
                {state.busy ? <Spinner /> : null}
                Retry
              </button>
            </div>
          ) : (
            <form onSubmit={isSetup ? submitSetup : submitLogin} className="space-y-4" noValidate>
              {state.notice ? (
                <p className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
                  {state.notice}
                </p>
              ) : null}

              {state.error ? (
                <p className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300" role="alert">
                  {state.error}
                </p>
              ) : null}

              {isSetup ? (
                <Field
                  id="setup-token"
                  label="Setup token"
                  type="password"
                  value={setupToken}
                  onChange={setSetupToken}
                  autoComplete="off"
                  hint="Set as SUPER_ADMIN_SETUP_TOKEN in the Pages project, then remove it."
                />
              ) : null}

              <Field
                id="password"
                label="Password"
                type="password"
                value={password}
                onChange={setPassword}
                autoComplete={isSetup ? "new-password" : "current-password"}
                hint={isSetup ? "At least 12 characters. It never leaves this browser." : undefined}
              />

              {isSetup ? (
                <Field
                  id="confirm"
                  label="Confirm password"
                  type="password"
                  value={confirm}
                  onChange={setConfirm}
                  autoComplete="new-password"
                />
              ) : null}

              <button
                type="submit"
                disabled={state.busy}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#cc0000] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#9f0000] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {state.busy ? <Spinner /> : null}
                {state.busy ? state.busyLabel : isSetup ? "Create Super Admin account" : "Sign in"}
              </button>

              {state.busy ? (
                <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">
                  Deriving 600,000 key iterations on purpose — this takes about a second.
                </p>
              ) : null}
            </form>
          )}
        </div>

        <p className="mt-5 text-center text-xs leading-relaxed text-zinc-500 dark:text-zinc-500">
          Not linked from the public site. Sessions expire automatically and every request is
          checked by the server, not by what this page hides.
        </p>
      </div>
    </div>
  );
}
