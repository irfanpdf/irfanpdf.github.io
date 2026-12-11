/* The Super Admin account record, stored in Cloudflare KV.
 *
 * WHY KV AND NOT SOMETHING ELSE
 * -----------------------------
 * The site is a static export with no server, no database and no filesystem,
 * so the only durable storage Cloudflare offers a Pages project is a binding.
 * KV is the smallest of them and is generous enough for one account: the whole
 * phase-1 workload is one read per authenticated request and one write per
 * password change, against a free-tier allowance of 100,000 reads and 1,000
 * writes a day.
 *
 * Sessions deliberately do NOT live here - they are signed cookies (see
 * session.ts), so staying logged in costs no KV reads at all.
 *
 * If the binding is missing the store fails CLOSED: every endpoint answers
 * 503 `store_not_configured` with instructions rather than quietly inventing
 * an account somewhere less durable.
 */

export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * One Super Admin account.
 *
 * `clientSalt` / `clientIterations` are the parameters the browser uses to
 * turn the password into `proof` (K) - stored here so a later login uses
 * exactly the same derivation, and so no downgrade is possible: the server
 * always re-derives with these stored values, never with whatever a client
 * claims in its request body.
 *
 * `verifier` is V = PBKDF2(proof, serverSalt, serverIterations) and is the
 * only credential-shaped value on disk.
 *
 * Two counters, both copied into every session so no session list is needed:
 *
 *   gen     password generation - bumped when the password changes, so a
 *           password change ends every session issued before it;
 *   epoch   session epoch - bumped on sign-out as well as on a password
 *           change, so "sign out" really revokes the token instead of only
 *           clearing this browser's copy of it (a stateless token cannot be
 *           revoked any other way without a deny-list).
 *
 * A session is valid only while its epoch matches the account's.
 */
export interface SuperAdminRecord {
  v: 1;
  id: "superadmin";
  clientSalt: string;
  clientIterations: number;
  serverSalt: string;
  serverIterations: number;
  verifier: string;
  gen: number;
  epoch: number;
  createdAt: number;
  updatedAt: number;
}

export const ACCOUNT_KEY = "sa:account";

/** Thrown when the project has no KV binding; callers turn it into a 503. */
export class StoreNotConfigured extends Error {
  constructor() {
    super("ADMIN_STORE KV binding is not configured");
    this.name = "StoreNotConfigured";
  }
}

export interface StoreEnv {
  ADMIN_STORE?: KVLike;
}

/** Returns the binding or throws `StoreNotConfigured`. */
export function requireStore(env: StoreEnv): KVLike {
  if (!env.ADMIN_STORE) throw new StoreNotConfigured();
  return env.ADMIN_STORE;
}

/** The account record, or null when nobody has been set up yet. */
export async function loadAccount(env: StoreEnv): Promise<SuperAdminRecord | null> {
  const raw = await requireStore(env).get(ACCOUNT_KEY);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt record must not be treated as "no account": that would open
    // setup again and let a second account be created alongside the first.
    throw new Error("stored account record is not valid JSON");
  }
  if (!isSuperAdminRecord(parsed)) throw new Error("stored account record is not valid JSON");
  // Records written before the session epoch existed verify as epoch 0, which
  // no session can carry, so an upgrade cannot accidentally leave old sessions
  // alive - it retires them.
  if (typeof parsed.epoch !== "number") parsed.epoch = 0;
  return parsed;
}

/**
 * Shape check for a stored (or uploaded) account record.
 *
 * Exported because the restore path validates a file against exactly the
 * same rules the store applies to what it reads - a backup must not be able
 * to put a record into KV that the store itself would later reject.
 */
export function isSuperAdminRecord(value: unknown): value is SuperAdminRecord {
  if (value === null || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    r.v === 1 &&
    r.id === "superadmin" &&
    typeof r.clientSalt === "string" &&
    typeof r.clientIterations === "number" &&
    typeof r.serverSalt === "string" &&
    typeof r.serverIterations === "number" &&
    typeof r.verifier === "string" &&
    typeof r.gen === "number" &&
    typeof r.createdAt === "number" &&
    typeof r.updatedAt === "number"
  );
}

export async function saveAccount(env: StoreEnv, record: SuperAdminRecord): Promise<void> {
  await requireStore(env).put(ACCOUNT_KEY, JSON.stringify(record));
}

/** True when setup has already happened. */
export async function accountExists(env: StoreEnv): Promise<boolean> {
  return (await loadAccount(env)) !== null;
}
