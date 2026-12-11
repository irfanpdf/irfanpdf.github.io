/* The Super Admin activity log.
 *
 * WHAT IT IS
 * An append-only record of the security-relevant things that happen to the
 * panel: setup, sign-ins and their failures, sign-outs, password changes and
 * direct probes of the dashboard route. There is deliberately no endpoint
 * that writes it from a request body, none that edits an event and none that
 * deletes one - the API exposing it is GET-only, so a session (or a stolen
 * session) cannot rewrite what it did.
 *
 * WHY IT IS SHAPED LIKE THIS - KV'S FREE TIER
 * -------------------------------------------
 * KV allows 1,000 writes a day. Every event costs one write, so a naive
 * "append on every failure" log hands an attacker a free way to exhaust the
 * quota: hammer the sign-in endpoint and the audit log itself stops working.
 * Two counters guard against that:
 *
 *   1. COALESCING. Noisy event types (failed sign-in, refused access, rate
 *      limit trips) are written at most once per COALESCE_MS window per type.
 *      Identical events inside the window are held in this isolate's memory
 *      and folded into the next event as `suppressed`. Worst case for a
 *      failure flood is therefore one write per five minutes per type - about
 *      288/day - instead of one per request.
 *   2. A DAILY CAP. A bucket stops growing at MAX_EVENTS_PER_DAY; further
 *      events increment `dropped` instead, so the log reports that it lost
 *      events rather than pretending the day was quiet.
 *
 * The `suppressed` count is per isolate: if Cloudflare recycles the isolate
 * mid-window the pending count is lost and the log under-reports by that
 * amount. That trade is stated here and in the deployment doc rather than
 * hidden, because the alternative - writing every event - risks the quota
 * itself.
 *
 * RETENTION
 * Each day is one key (`sa:audit:YYYY-MM-DD`, UTC) written with a 40-day
 * TTL, so old days expire without anyone paying a write to delete them.
 *
 * FAILURE BEHAVIOUR
 * recordAudit() never throws. A log that cannot be written must not break a
 * sign-in or lock the admin out; failures are counted in memory and reported
 * by GET /api/superadmin/health, so silence is visible instead of assumed.
 */

import { requireStore, type KVLike } from "./store.ts";

export type AuditType =
  | "setup"
  | "login_success"
  | "login_failure"
  | "login_rate_limited"
  | "logout"
  | "password_change"
  | "access_denied"
  | "backup_created"
  | "restore_applied"
  | "patch_uploaded"
  | "patch_downloaded"
  | "version_changed"
  | "deployment_rolled_back"
  | "deployment_rollback_failed";

export interface AuditEvent {
  /** Unique id, so an entry can be pointed at without exposing its index. */
  id: string;
  /** Epoch milliseconds. */
  at: number;
  type: AuditType;
  /** Account id, or "anonymous" when nobody was signed in. */
  actor: string;
  /** Address the request came from, as Cloudflare reported it. */
  ip: string;
  /** Short human note. Never a secret, never a password, never a token. */
  detail?: string;
  /** How many identical events were folded into this one (see header). */
  suppressed?: number;
}

interface AuditBucket {
  v: 1;
  events: AuditEvent[];
  /** Events refused because the daily cap was reached. */
  dropped?: number;
}

/** Event types whose volume an attacker controls. */
const NOISY_TYPES: ReadonlySet<AuditType> = new Set<AuditType>([
  "login_failure",
  "login_rate_limited",
  "access_denied",
]);

/** At most one KV write per noisy type per window. */
export const COALESCE_MS = 5 * 60 * 1000;
/** Events kept per day; beyond this the bucket counts drops instead. */
export const MAX_EVENTS_PER_DAY = 400;
/** Bucket TTL, comfortably past the documented 30-day retention window. */
export const RETENTION_SECONDS = 40 * 24 * 60 * 60;
/** Days a backup walks back - the same window the TTL keeps alive. */
export const RETENTION_DAYS = RETENTION_SECONDS / (24 * 60 * 60);
const MAX_DETAIL = 160;
const MAX_DAYS = 30;
/** Ceiling on a single read, so one request cannot ask for an unbounded page. */
export const MAX_EVENTS_PER_READ = 500;

/** `sa:audit:2026-12-10` for a timestamp, in UTC so days do not drift. */
export function dayKey(now: number): string {
  return auditKeyForDay(new Date(now).toISOString().slice(0, 10));
}

/** The key for a UTC date string already in `YYYY-MM-DD` form. */
export function auditKeyForDay(day: string): string {
  return `sa:audit:${day}`;
}

/** Diagnostics for the health endpoint, counted in this isolate. */
interface AuditCounters {
  writes: number;
  failures: number;
  corrupt: number;
  pending: Partial<Record<AuditType, number>>;
}

const counters: AuditCounters = { writes: 0, failures: 0, corrupt: 0, pending: {} };

/** Snapshot of the counters above. Read-only; the health endpoint reports it. */
export function auditDiagnostics(): Readonly<AuditCounters> {
  return {
    writes: counters.writes,
    failures: counters.failures,
    corrupt: counters.corrupt,
    pending: { ...counters.pending },
  };
}

/** Test hook: forget the in-memory counters. Not used by the endpoints. */
export function resetAuditState(): void {
  counters.writes = 0;
  counters.failures = 0;
  counters.corrupt = 0;
  counters.pending = {};
}

function truncateDetail(detail: string | undefined): string | undefined {
  if (typeof detail !== "string" || detail.length === 0) return undefined;
  return detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL - 1)}…` : detail;
}

/**
 * Read a day's bucket.
 *
 * A value that is not valid JSON is not silently treated as an empty day -
 * that would overwrite evidence on the next write. The raw bytes are copied
 * to a side key first, so nothing is lost, and the event is counted so the
 * health check can say the log has a damaged day.
 *
 * `preserve: false` skips that side-key write. The backup export reads every
 * day in one request and must not spend KV writes (or mutate anything) just
 * to look at the log; it reports corrupt days instead of copying them.
 *
 * `present` distinguishes "this day was never written" from "this day exists
 * but was unreadable", which the export needs and a reader does not.
 */
async function readBucket(
  store: KVLike,
  key: string,
  preserve = true,
): Promise<{ bucket: AuditBucket; corrupt: boolean; present: boolean }> {
  const raw = await store.get(key);
  if (raw === null) return { bucket: { v: 1, events: [] }, corrupt: false, present: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    counters.corrupt += 1;
    if (preserve) {
      try {
        await store.put(`${key}:corrupt`, raw, { expirationTtl: RETENTION_SECONDS });
      } catch {
        counters.failures += 1;
      }
    }
    return { bucket: { v: 1, events: [] }, corrupt: true, present: true };
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as AuditBucket).events)
  ) {
    counters.corrupt += 1;
    return { bucket: { v: 1, events: [] }, corrupt: true, present: true };
  }
  const bucket = parsed as AuditBucket;
  if (typeof bucket.dropped !== "number") delete bucket.dropped;
  return { bucket, corrupt: false, present: true };
}

/**
 * Append one event. Never throws, never rejects the caller's request.
 *
 * `now` is injectable so tests can step the coalescing window without
 * sleeping.
 */
export async function recordAudit(
  env: { ADMIN_STORE?: KVLike },
  input: { type: AuditType; actor: string; ip: string; detail?: string },
  now = Date.now(),
): Promise<void> {
  try {
    const store = requireStore(env);
    const key = dayKey(now);
    const { bucket } = await readBucket(store, key);

    // Coalesce: the same noisy type inside the window costs no write. The
    // count waits in memory for the next event of that type to carry.
    if (NOISY_TYPES.has(input.type)) {
      const last = [...bucket.events].reverse().find((event) => event.type === input.type);
      if (last && now - last.at < COALESCE_MS) {
        counters.pending[input.type] = (counters.pending[input.type] ?? 0) + 1;
        return;
      }
    }

    const event: AuditEvent = {
      id: crypto.randomUUID(),
      at: now,
      type: input.type,
      actor: input.actor,
      ip: input.ip,
    };
    const detail = truncateDetail(input.detail);
    if (detail) event.detail = detail;
    const carried = counters.pending[input.type] ?? 0;
    if (carried > 0) {
      event.suppressed = carried;
      counters.pending[input.type] = 0;
    }

    if (bucket.events.length >= MAX_EVENTS_PER_DAY) {
      bucket.dropped = (bucket.dropped ?? 0) + 1;
    } else {
      bucket.events.push(event);
    }

    await store.put(key, JSON.stringify(bucket), { expirationTtl: RETENTION_SECONDS });
    counters.writes += 1;
  } catch {
    // A missing binding and a KV failure are the same to the caller: the
    // event is lost, the failure counter says so, and the request that
    // triggered it still succeeds. Health reports the counter, so silence is
    // visible rather than assumed.
    counters.failures += 1;
  }
}

export interface AuditQuery {
  /** How many days back to read, 1..30. Default 7. */
  days?: number;
  /** Maximum events returned, 1..500. Default 100. */
  limit?: number;
  /** Keep only this event type. */
  type?: AuditType;
  /** Read "as of" this time. Defaults to now; tests pass a fixed clock. */
  now?: number;
}

export interface AuditPage {
  events: AuditEvent[];
  /** Events matching the filter before `limit` was applied. */
  total: number;
  /** Days actually read (keys that existed). */
  daysRead: number;
  /** Sum of `dropped` across the days read. */
  dropped: number;
  /** True when `total` exceeded `limit`. */
  truncated: boolean;
}

/** Runtime list of the types, for validation and for the UI's filter. */
export const AuditTypeValues: Record<AuditType, AuditType> = {
  setup: "setup",
  login_success: "login_success",
  login_failure: "login_failure",
  login_rate_limited: "login_rate_limited",
  logout: "logout",
  password_change: "password_change",
  access_denied: "access_denied",
  backup_created: "backup_created",
  restore_applied: "restore_applied",
  patch_uploaded: "patch_uploaded",
  patch_downloaded: "patch_downloaded",
  version_changed: "version_changed",
  deployment_rolled_back: "deployment_rolled_back",
  deployment_rollback_failed: "deployment_rollback_failed",
};

/** True for the event types this log knows about. */
export function isAuditType(value: unknown): value is AuditType {
  return typeof value === "string" && (Object.values(AuditTypeValues) as string[]).includes(value);
}

/**
 * Read the most recent events across the last `days` buckets.
 *
 * Reads are cheap (100,000/day) compared with writes, so the days are read
 * in parallel and merged here rather than maintaining a second index that
 * would need a write per event.
 */
export async function loadAudit(env: { ADMIN_STORE?: KVLike }, query: AuditQuery = {}): Promise<AuditPage> {
  const days = Math.min(MAX_DAYS, Math.max(1, Math.floor(query.days ?? 7)));
  const limit = Math.min(MAX_EVENTS_PER_READ, Math.max(1, Math.floor(query.limit ?? 100)));
  const store = requireStore(env);

  const now = query.now ?? Date.now();
  const keys: string[] = [];
  for (let i = 0; i < days; i++) keys.push(dayKey(now - i * 24 * 60 * 60 * 1000));

  const buckets = await Promise.all(keys.map(async (key) => (await readBucket(store, key)).bucket));

  const events: AuditEvent[] = [];
  let dropped = 0;
  let daysRead = 0;
  for (const bucket of buckets) {
    dropped += bucket.dropped ?? 0;
    if (bucket.events.length > 0) daysRead += 1;
    for (const event of bucket.events) {
      if (query.type && event.type !== query.type) continue;
      events.push(event);
    }
  }
  events.sort((a, b) => b.at - a.at);

  const total = events.length;
  return {
    events: events.slice(0, limit),
    total,
    daysRead,
    dropped,
    truncated: total > limit,
  };
}

/* ------------------------------------------------------------------ backup */

/** One day of the log, in the shape a backup file carries. */
export interface AuditBackupDay {
  /** UTC date, `YYYY-MM-DD`. */
  day: string;
  events: AuditEvent[];
  dropped?: number;
}

export interface AuditBackup {
  days: AuditBackupDay[];
  totalEvents: number;
  /** Days whose stored value was not valid JSON and could not be copied. */
  corruptDays: number;
  /** True when the event budget stopped collection before the oldest day. */
  truncated: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Collect the log for a backup file, newest day first.
 *
 * Three properties this has on purpose:
 *
 *   - READ-ONLY. It never writes: a corrupt day is reported, not copied to a
 *     side key, because an export must not spend the KV write budget or
 *     mutate the log it is copying. `preserve: false` is what tells
 *     readBucket to skip that side effect.
 *   - BOUNDED. At most `maxEvents` events in total, whole days at a time, so
 *     the JSON.stringify on the other side stays inside the 10 ms CPU budget
 *     (see functions/lib/backup.ts for the measurement). When the budget runs
 *     out the file says `truncated: true` instead of quietly dropping the
 *     older days; those days remain in KV untouched.
 *   - NO `list()`. The retention window is a known 40 days, so the keys are
 *     simply walked back from `now`. That keeps KVLike at get/put/delete -
 *     the surface every stand-in already implements - and costs at most 40
 *     reads, which is nothing against 100,000/day.
 *
 * `now` is injectable so tests can pin the day keys.
 */
export async function collectAuditForBackup(
  env: { ADMIN_STORE?: KVLike },
  now = Date.now(),
  maxEvents = 3_000,
): Promise<AuditBackup> {
  const store = requireStore(env);
  const days: AuditBackupDay[] = [];
  let totalEvents = 0;
  let corruptDays = 0;
  let truncated = false;

  for (let i = 0; i < RETENTION_DAYS; i++) {
    const day = new Date(now - i * DAY_MS).toISOString().slice(0, 10);
    const { bucket, corrupt, present } = await readBucket(store, auditKeyForDay(day), false);
    if (!present) continue;
    if (corrupt) {
      corruptDays += 1;
      continue;
    }
    if (totalEvents + bucket.events.length > maxEvents) {
      truncated = true;
      break;
    }
    const entry: AuditBackupDay = { day, events: bucket.events };
    if (typeof bucket.dropped === "number") entry.dropped = bucket.dropped;
    days.push(entry);
    totalEvents += bucket.events.length;
  }

  return { days, totalEvents, corruptDays, truncated };
}
