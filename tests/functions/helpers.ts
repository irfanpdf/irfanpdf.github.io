/* Shared fixtures for the Super Admin function tests.
 *
 * The endpoints are imported and called directly with real `Request` objects,
 * so what runs here is the same code Cloudflare will run - only the KV
 * namespace is an in-memory stand-in, because the contract is just
 * get/put/delete over string keys.
 */

import type { AdminEnv } from "../../functions/lib/admin.ts";
import type { KVLike } from "../../functions/lib/store.ts";
import { resetRateLimits } from "../../functions/lib/http.ts";
import { resetAuditState } from "../../functions/lib/audit.ts";

export const TEST_SECRET = "unit-test-signing-secret-0123456789abcdef0123456789abcdef";
export const TEST_SETUP_TOKEN = "unit-test-setup-token-0123456789";
export const TEST_IP = "203.0.113.10";

/** In-memory KV with the same surface the endpoints use. */
export function memoryKV(): KVLike & { snapshot(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    async put(key: string, value: string): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    snapshot: () => map,
  };
}

export function makeEnv(overrides: Partial<AdminEnv> = {}): AdminEnv {
  return {
    ADMIN_STORE: memoryKV(),
    SUPER_ADMIN_SESSION_SECRET: TEST_SECRET,
    SUPER_ADMIN_SETUP_TOKEN: TEST_SETUP_TOKEN,
    ...overrides,
  };
}

export function post(path: string, body: unknown, headers: Record<string, string> = {}, ip = TEST_IP): Request {
  return new Request(`https://irfanpdf.pages.dev${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip, ...headers },
    body: JSON.stringify(body),
  });
}

export function get(path: string, headers: Record<string, string> = {}, ip = TEST_IP): Request {
  return new Request(`https://irfanpdf.pages.dev${path}`, {
    method: "GET",
    headers: { "CF-Connecting-IP": ip, ...headers },
  });
}

export async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/** The session cookie from a response, as a `Cookie` header value. */
export function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) throw new Error("response carried no Set-Cookie");
  return raw.split(";")[0];
}

/** Rate-limit and audit counters live in module state, so every test starts clean. */
export function resetIsolateState(): void {
  resetRateLimits();
  resetAuditState();
}
