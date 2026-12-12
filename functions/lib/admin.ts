/* Environment access, request guards and the handler shape for Pages Functions.
 *
 * Nothing in the Super Admin API trusts a value just because it arrived in a
 * request: the secret comes from configuration, the account record comes from
 * KV, and every guard below fails closed with an operator-readable message
 * rather than falling through to a permissive default.
 */

import { timingSafeEqualHex } from "./crypto.ts";
import { jsonError, type RateLimitResult } from "./http.ts";
import { StoreNotConfigured, loadAccount, type KVLike, type SuperAdminRecord } from "./store.ts";
import {
  CSRF_HEADER_NAME,
  requestHasValidCsrf,
  sessionFromRequest,
  type SessionPayload,
} from "./session.ts";

/** Bindings and variables this API reads. All optional in the type, all checked at use. */
export interface AdminEnv {
  /** KV namespace holding the account record. Required. */
  ADMIN_STORE?: KVLike;
  /** Static asset binding, provided automatically by Pages. */
  ASSETS?: { fetch(input: Request | string): Promise<Response> };
  /** Signs sessions and CSRF tokens. Required, >= 32 characters. */
  SUPER_ADMIN_SESSION_SECRET?: string;
  /** One-time gate for first-time setup. Required only while setting up. */
  SUPER_ADMIN_SETUP_TOKEN?: string;
  /** Session lifetime in seconds. Optional, default 8 h. */
  SUPER_ADMIN_SESSION_TTL?: string;
  /** Server-side KDF iterations. Optional, default 6000. */
  SUPER_ADMIN_SERVER_ITERATIONS?: string;
  /* Optional: live-site rollback (see functions/lib/deploy.ts). All three
   * or none - the panel reports the missing names and shows no button. */
  SUPER_ADMIN_DEPLOY_TOKEN?: string;
  SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID?: string;
  SUPER_ADMIN_PAGES_PROJECT?: string;
  /** Injected by Pages at build AND at runtime; absent locally. */
  CF_PAGES_COMMIT_SHA?: string;
  CF_PAGES_BRANCH?: string;
  CF_PAGES_URL?: string;
}

/** What a Pages Function receives. */
export interface FnContext {
  request: Request;
  env: AdminEnv;
  params: Record<string, string | string[]>;
}

export type FnHandler = (context: FnContext) => Response | Promise<Response>;

/**
 * Minimum client-side PBKDF2 iterations.
 *
 * 600,000 is the OWASP 2023 recommendation for PBKDF2-HMAC-SHA-256. It is
 * enforced on setup so a hand-crafted client cannot register a weak record,
 * and it is what every later login is asked to reproduce.
 */
export const CLIENT_ITERATIONS_MIN = 600_000;

/** Server-side iterations: enough that V != K, small enough for a 10 ms budget. */
export const DEFAULT_SERVER_ITERATIONS = 6_000;

export const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60;

const SECRET_MIN_LENGTH = 32;

/** The signing secret, or null when it is missing/too short. */
export function sessionSecretOrNull(env: AdminEnv): string | null {
  const secret = env.SUPER_ADMIN_SESSION_SECRET;
  if (typeof secret !== "string" || secret.length < SECRET_MIN_LENGTH) return null;
  return secret;
}

/** The signing secret, or a 503 explaining exactly what to set. */
export function requireSecret(env: AdminEnv): string | Response {
  const secret = sessionSecretOrNull(env);
  if (secret) return secret;
  return jsonError(
    503,
    "server_misconfigured",
    `Set the SUPER_ADMIN_SESSION_SECRET environment variable on this Pages project ` +
      `to at least ${SECRET_MIN_LENGTH} random characters, then retry. ` +
      `Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`,
  );
}

/** Session lifetime, bounded so a mis-typed value cannot mint permanent sessions. */
export function sessionTtlSeconds(env: AdminEnv): number {
  const raw = Number.parseInt(env.SUPER_ADMIN_SESSION_TTL ?? "", 10);
  if (!Number.isFinite(raw)) return DEFAULT_SESSION_TTL_SECONDS;
  return Math.min(24 * 60 * 60, Math.max(5 * 60, raw));
}

/** Server-side KDF iterations, bounded to fit the 10 ms CPU budget with margin. */
export function serverIterations(env: AdminEnv): number {
  const raw = Number.parseInt(env.SUPER_ADMIN_SERVER_ITERATIONS ?? "", 10);
  if (!Number.isFinite(raw)) return DEFAULT_SERVER_ITERATIONS;
  // 1,000 is the floor: below that V stops being a meaningful second barrier.
  // 30,000 is the ceiling: measured ~5,800 iterations/ms, so even a slow
  // isolate finishes inside the 10 ms limit.
  return Math.min(30_000, Math.max(1_000, raw));
}

/**
 * Is SUPER_ADMIN_SETUP_TOKEN present and long enough to be a real gate?
 *
 * Kept separate from `setupTokenValid` so the refusal can say which of the
 * two things is wrong: a project with no variable needs different
 * instructions from a project whose operator just mistyped the value, and
 * telling someone to "set" a variable that is already set sends them in
 * circles at exactly the moment they are trying to get in.
 */
export function setupTokenConfigured(env: AdminEnv): boolean {
  const expected = env.SUPER_ADMIN_SETUP_TOKEN;
  return typeof expected === "string" && expected.length >= 16;
}

/**
 * Compare the supplied setup token with SUPER_ADMIN_SETUP_TOKEN.
 *
 * Returns false when the variable is not set at all - setup stays locked
 * until an operator deliberately opens it, which is what keeps the first
 * visitor to a fresh deploy from becoming the owner of the panel.
 */
export function setupTokenValid(env: AdminEnv, supplied: unknown): boolean {
  if (!setupTokenConfigured(env)) return false;
  if (typeof supplied !== "string" || supplied.length === 0) return false;
  return timingSafeEqualHex(supplied, env.SUPER_ADMIN_SETUP_TOKEN as string);
}

/** Turn any store failure into the right operator-facing status code. */
export function storeErrorResponse(error: unknown): Response {
  if (error instanceof StoreNotConfigured) {
    return jsonError(
      503,
      "store_not_configured",
      "This project has no ADMIN_STORE KV binding, so there is nowhere to keep the " +
        "Super Admin account. Create a KV namespace, bind it to this Pages project as " +
        "ADMIN_STORE (Settings > Functions > KV namespace bindings), and redeploy.",
    );
  }
  if (error instanceof Error && error.message.includes("not valid JSON")) {
    return jsonError(
      500,
      "store_corrupt",
      "The stored account record could not be read. Nothing was changed. Restore the " +
        "record from a backup, or clear the sa:account key to run first-time setup again.",
    );
  }
  return jsonError(500, "store_unavailable", "The account store could not be read. Nothing was changed.");
}

export type AuthResult = { ok: true; session: SessionPayload; account: SuperAdminRecord } | { ok: false; response: Response };

/**
 * Require a live session.
 *
 * Three separate checks, all necessary:
 *   1. the cookie verifies and has not expired (cheap, stateless);
 *   2. the account still exists;
 *   3. the session's epoch still matches the account's - this is what makes
 *      BOTH "change password" and "sign out" end every session issued earlier,
 *      without a session list anywhere.
 */
export async function requireAuth(request: Request, env: AdminEnv): Promise<AuthResult> {
  const secretOrResponse = requireSecret(env);
  if (typeof secretOrResponse !== "string") return { ok: false, response: secretOrResponse };

  const session = await sessionFromRequest(request, secretOrResponse);
  if (!session) {
    return { ok: false, response: jsonError(401, "access_denied", "Sign in to the Super Admin panel to continue.") };
  }

  let account: SuperAdminRecord | null;
  try {
    account = await loadAccount(env);
  } catch (error) {
    return { ok: false, response: storeErrorResponse(error) };
  }

  if (!account) {
    return { ok: false, response: jsonError(401, "access_denied", "No Super Admin account exists yet.") };
  }
  if (account.epoch !== session.epoch) {
    return {
      ok: false,
      response: jsonError(401, "session_revoked", "This session was ended. Sign in again."),
    };
  }
  return { ok: true, session, account };
}

/**
 * Require the CSRF header on a state-changing request.
 * Returns null when the request is allowed, otherwise the response to send.
 */
export async function requireCsrf(
  request: Request,
  session: SessionPayload,
  env: AdminEnv,
): Promise<Response | null> {
  const secretOrResponse = requireSecret(env);
  if (typeof secretOrResponse !== "string") return secretOrResponse;
  if (await requestHasValidCsrf(request, session, secretOrResponse)) return null;
  return jsonError(
    403,
    "csrf_failed",
    `Missing or invalid ${CSRF_HEADER_NAME} header. Reload the panel and try again.`,
  );
}

/** Apply a rate-limit decision as a response, or null when the call may proceed. */
export function rateLimitResponse(result: RateLimitResult, message: string): Response | null {
  if (result.ok) return null;
  return jsonError(429, "rate_limited", message, { "Retry-After": String(result.retryAfterSeconds) });
}
