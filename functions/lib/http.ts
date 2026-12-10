/* Response helpers, client identification and rate limiting.
 *
 * Everything the Super Admin API returns is JSON with `Cache-Control: no-store`
 * - a cached auth response is an auth bug - plus the same nosniff/referrer
 * headers the static site already ships in out/_headers.
 */

/** Base headers for every API response. */
export function securityHeaders(): Record<string, string> {
  return {
    "Cache-Control": "no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  };
}

/** JSON response with the security headers applied. */
export function json(data: unknown, status = 200, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...securityHeaders(), ...extra },
  });
}

/**
 * Uniform error shape: `{ error: <machine code>, message: <human text> }`.
 *
 * `message` is written for the person operating the panel, never for an
 * attacker - it says what to fix, not how the check works.
 */
export function jsonError(status: number, error: string, message: string, extra?: Record<string, string>): Response {
  return json({ error, message }, status, extra);
}

/** 405 for a method the endpoint does not implement. */
export function methodNotAllowed(allow: string): Response {
  return jsonError(405, "method_not_allowed", `This endpoint only accepts ${allow}.`, { Allow: allow });
}

/**
 * The caller's IP, as Cloudflare saw it.
 *
 * `CF-Connecting-IP` is set by Cloudflare and is not spoofable from the
 * public internet; `request.headers` on a Pages Function carries it. When it
 * is absent (local testing) we fall back to a stable sentinel so the rate
 * limiter still has something to key on.
 */
export function clientIp(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for");
  if (ip) return ip.split(",")[0].trim();
  return "local";
}

/**
 * In-memory sliding-window counters.
 *
 * SCOPE, STATED HONESTLY
 * The map lives in the Worker isolate, so a limit is per isolate rather than
 * global. Isolates are long-lived and are chosen per client, so one attacker
 * address keeps landing on the same isolate and is limited as intended. What
 * this does NOT survive is isolate recycling, which resets the counters.
 * Durable, cross-isolate attempt history belongs with the audit log in phase
 * 2, where writes are batched - KV's free tier allows only 1,000 writes/day,
 * and writing on every failed attempt would hand an attacker a way to exhaust
 * the quota itself.
 *
 * TWO SHAPES, ON PURPOSE
 *   rateLimit()      check-then-count. For endpoints where every request is
 *                    suspect (challenge, setup): the N+1th is refused without
 *                    doing the work.
 *   checkLimit() /   count separately from the check. Login needs this,
 *   recordAttempt()  because the account counter must hold FAILURES ONLY -
 *                    a successful sign-in has to clear it, or eight good
 *                    logins would lock the admin out of their own panel.
 *
 * WHY THE ACCOUNT CHECK HAPPENS BEFORE THE PASSWORD IS VERIFIED
 * Checking after verification would mean every guess is still evaluated, so
 * the lockout would be cosmetic and a distributed attacker could guess at
 * full speed. Checking first bounds guessing across ALL addresses at once,
 * which is the property that matters for one high-value account. The cost is
 * that a wrong-password flood also stops the right password for the length of
 * the window - a ten-minute wait, accepted deliberately, and recorded here so
 * nobody is surprised by it.
 *
 * Counting: the address counter counts every attempt, success or failure.
 */
const MAX_BUCKETS = 5000;
const buckets = new Map<string, number[]>();

export interface RateLimitResult {
  ok: boolean;
  retryAfterSeconds: number;
}

function prune(cutoff: number): void {
  if (buckets.size <= MAX_BUCKETS) return;
  for (const [key, hits] of buckets) {
    if (hits.length === 0 || hits[hits.length - 1] <= cutoff) buckets.delete(key);
  }
}

function notLimited(key: string, hits: number[], windowMs: number, now: number): RateLimitResult {
  buckets.set(key, hits);
  const retryAfterMs = hits.length > 0 ? hits[0] + windowMs - now : windowMs;
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
}

/** Read-only: has this key already used its allowance? */
export function checkLimit(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
  const cutoff = now - windowMs;
  const hits = (buckets.get(key) ?? []).filter((t) => t > cutoff);
  if (hits.length >= limit) return notLimited(key, hits, windowMs, now);
  buckets.set(key, hits);
  prune(cutoff);
  return { ok: true, retryAfterSeconds: 0 };
}

/** Count one event against a key. */
export function recordAttempt(key: string, now = Date.now()): void {
  const hits = buckets.get(key) ?? [];
  hits.push(now);
  buckets.set(key, hits);
}

/** Forget a key entirely - used when a successful sign-in resets failures. */
export function clearAttempts(key: string): void {
  buckets.delete(key);
}

/** Check-then-count in one call, for endpoints where every request counts. */
export function rateLimit(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
  const decision = checkLimit(key, limit, windowMs, now);
  if (!decision.ok) return decision;
  recordAttempt(key, now);
  return decision;
}

/** Test hook: forget every counter. Not used by the endpoints. */
export function resetRateLimits(): void {
  buckets.clear();
}

/**
 * How many rate-limit keys this isolate is currently tracking.
 *
 * Reported by GET /api/superadmin/health so the panel can show that the
 * counters are real and in memory - and, by the same token, that they belong
 * to one isolate and reset when Cloudflare recycles it.
 */
export function rateLimitStats(): { keys: number; oldestHit: number | null } {
  let oldest: number | null = null;
  for (const hits of buckets.values()) {
    if (hits.length === 0) continue;
    const first = hits[0];
    if (oldest === null || first < oldest) oldest = first;
  }
  return { keys: buckets.size, oldestHit: oldest };
}

/**
 * Parse a JSON body, bounded in size.
 *
 * A Worker already caps request bodies, but parsing unbounded input into an
 * object is still worth guarding: auth bodies are a few hundred bytes.
 */
export async function readJsonBody<T>(request: Request, maxBytes = 8192): Promise<T | null> {
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as T;
  } catch {
    return null;
  }
}
