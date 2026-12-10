/* Stateless signed session cookies.
 *
 * A session is `<base64url(payload)>.<hmac-sha256(payload)>`, signed with
 * SUPER_ADMIN_SESSION_SECRET. Nothing is stored server-side, so:
 *
 *   - verifying costs one HMAC, no KV read;
 *   - a stolen cookie cannot be forged without the secret;
 *   - expiry is inside the token (`exp`), so an expired session fails even if
 *     the cookie is still on the wire;
 *   - `epoch` ties the session to the account's session epoch, which sign-out
 *     and password changes both bump - that is what revokes a token without
 *     keeping a session list anywhere (checked against the stored account
 *     record on each authenticated request).
 *
 * The cookie is `__Host-` prefixed: that forces `Secure`, `Path=/` and no
 * `Domain`, which is what stops a subdomain from minting or shadowing it.
 * `SameSite=Strict` blocks cross-site sends entirely, and the CSRF header
 * (below) is the second layer for the cases Strict does not cover.
 */

import { hmacHex, timingSafeEqualHex } from "./crypto.ts";

export const SESSION_COOKIE = "__Host-ipdf_sa";
export const CSRF_HEADER_NAME = "X-CSRF-Token";
export const SESSION_COOKIE_MAX_AGE_DEFAULT = 8 * 60 * 60;

export interface SessionPayload {
  /** Account id. Always "superadmin" in phase 1. */
  sub: string;
  role: "superadmin";
  /** Session epoch this token was issued against. Bumped by sign-out and by a password change. */
  epoch: number;
  /** Issued-at, epoch seconds. */
  iat: number;
  /** Expires-at, epoch seconds. */
  exp: number;
  /** Unique session id; also the input to the CSRF token. */
  jti: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function textToBase64Url(text: string): string {
  return bytesToBase64Url(new TextEncoder().encode(text));
}

function base64UrlToText(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Build the signed token. `now` is injectable so tests can move time. */
export async function signSession(
  payload: Omit<SessionPayload, "iat" | "exp" | "jti">,
  secret: string,
  ttlSeconds: number,
  now = Math.floor(Date.now() / 1000),
): Promise<{ token: string; payload: SessionPayload }> {
  const full: SessionPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds,
    jti: crypto.randomUUID().replace(/-/g, ""),
  };
  const body = textToBase64Url(JSON.stringify(full));
  const signature = await hmacHex(secret, body);
  return { token: `${body}.${signature}`, payload: full };
}

/**
 * Verify a token. Returns null for every failure mode - malformed, wrong
 * signature, expired, wrong shape - without saying which, because the caller
 * answers 401 either way.
 */
export async function verifySession(
  token: string | null | undefined,
  secret: string,
  now = Math.floor(Date.now() / 1000),
): Promise<SessionPayload | null> {
  if (typeof token !== "string" || token.length === 0) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;

  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = await hmacHex(secret, body);
  if (!timingSafeEqualHex(signature, expected)) return null;

  let payload: SessionPayload;
  try {
    const parsed: unknown = JSON.parse(base64UrlToText(body));
    if (parsed === null || typeof parsed !== "object") return null;
    payload = parsed as SessionPayload;
  } catch {
    return null;
  }

  if (typeof payload.exp !== "number" || payload.exp <= now) return null;
  if (typeof payload.iat !== "number") return null;
  if (typeof payload.jti !== "string" || payload.jti.length === 0) return null;
  if (typeof payload.epoch !== "number") return null;
  if (payload.sub !== "superadmin" || payload.role !== "superadmin") return null;
  return payload;
}

/**
 * CSRF token for a session: an HMAC over the session id, so it is bound to
 * this session and cannot be reused by another one. It is handed out by the
 * session endpoint (cross-origin scripts cannot read that response, which is
 * what makes it a synchroniser token rather than a guessable value).
 */
export async function csrfTokenFor(payload: SessionPayload, secret: string): Promise<string> {
  return hmacHex(secret, `csrf:${payload.jti}`);
}

/** True when the request carries the CSRF header matching this session. */
export async function requestHasValidCsrf(
  request: Request,
  payload: SessionPayload,
  secret: string,
): Promise<boolean> {
  const supplied = request.headers.get(CSRF_HEADER_NAME);
  if (!supplied) return false;
  const expected = await csrfTokenFor(payload, secret);
  return timingSafeEqualHex(supplied.toLowerCase(), expected);
}

/** Set the session cookie (HttpOnly so page JS cannot read the token). */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}

/** Expire the session cookie. */
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

/** Read one cookie out of a `Cookie` header. */
export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** Extract and verify the session from a request, or null. */
export async function sessionFromRequest(
  request: Request,
  secret: string,
  now = Math.floor(Date.now() / 1000),
): Promise<SessionPayload | null> {
  return verifySession(readCookie(request.headers.get("Cookie"), SESSION_COOKIE), secret, now);
}
