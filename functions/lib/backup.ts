/* The backup file format and its validation (phase 3).
 *
 * WHAT A BACKUP IS
 * The site itself is backed up by the repository - it is a static export in
 * git, so there is nothing here that needs copying. What is NOT anywhere else
 * is the small pile of state in KV: the Super Admin account record (the only
 * copy of the password verifier) and the activity log. This module defines
 * exactly what a file containing those looks like, and what the restore side
 * will accept.
 *
 * WHY VALIDATION IS THIS STRICT
 * A restore writes whatever it is given straight into KV, so the file is an
 * untrusted input even though it came from this panel: it could be hand-
 * edited, produced by a different build, or uploaded by anyone who holds a
 * session. Everything is therefore checked field by field - format, version,
 * day stamps, event shapes, counts - and a file that fails any check is
 * refused with a reason rather than partially applied. There is no
 * "best effort" path: half a restore is worse than none.
 *
 * WHY THE SIZE AND EVENT CAPS EXIST
 * Pages Functions on the free plan get 10 ms of CPU per request. JSON.parse
 * and JSON.stringify are CPU, and both scale with the file: measured on this
 * machine, 40 days at the log's own 400-events-per-day cap is ~2.4 MB and
 * costs ~9 ms to parse and ~9 ms to stringify - enough to blow the budget on
 * its own once validation is added. The caps below (3,000 events, 40 days,
 * 512 KB request body) keep the worst case near 2 ms with margin, and they
 * are enforced on BOTH sides: export stops at the event budget and marks the
 * file `truncated`, and restore refuses a file that exceeds it. Numbers were
 * chosen from the measurement, not guessed - see docs/SUPER-ADMIN-DEPLOYMENT.md.
 */

import { MAX_EVENTS_PER_DAY, RETENTION_DAYS, isAuditType, type AuditBackupDay, type AuditEvent } from "./audit.ts";
import { isSuperAdminRecord, type SuperAdminRecord } from "./store.ts";

/** Magic string, so a random JSON file is never mistaken for a backup. */
export const BACKUP_FORMAT = "irfanpdf-superadmin-backup";
/** Bumped only when an older file can no longer be read honestly. */
export const BACKUP_VERSION = 1;
/** Newest events a file may carry. ~480 KB worst case at ~160 bytes each. */
export const MAX_BACKUP_EVENTS = 3_000;
/** Audit days a file may carry; the log itself retains RETENTION_DAYS. */
export const MAX_BACKUP_DAYS = RETENTION_DAYS;
/** Largest restore body accepted, in bytes. */
export const MAX_RESTORE_BYTES = 512 * 1024;

/** One day of the log inside a file - the log's own shape, re-exported. */
export type BackupDay = AuditBackupDay;

export interface BackupFile {
  format: string;
  version: number;
  /** ISO 8601, UTC. */
  exportedAt: string;
  /** The account record as it stood, or null when there was none to copy. */
  account: SuperAdminRecord | null;
  audit: {
    days: BackupDay[];
    totalEvents: number;
    /** Days skipped because their stored value was not valid JSON. */
    corruptDays: number;
    /** True when the event budget stopped the export before older days. */
    truncated: boolean;
  };
}

export type ValidationResult =
  | { ok: true; backup: BackupFile }
  | { ok: false; reason: string };

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ID_PATTERN = /^[0-9a-f-]{16,64}$/i;

function isBackupEvent(value: unknown): value is AuditEvent {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    ID_PATTERN.test(e.id) &&
    typeof e.at === "number" &&
    Number.isFinite(e.at) &&
    isAuditType(e.type) &&
    typeof e.actor === "string" &&
    e.actor.length > 0 &&
    e.actor.length <= 64 &&
    typeof e.ip === "string" &&
    e.ip.length <= 64 &&
    (e.detail === undefined || (typeof e.detail === "string" && e.detail.length <= 400)) &&
    (e.suppressed === undefined || (Number.isInteger(e.suppressed) && (e.suppressed as number) >= 0))
  );
}

function fail(reason: string): ValidationResult {
  return { ok: false, reason };
}

/**
 * Decide whether an uploaded object may be written into the store.
 *
 * Every branch returns a reason written for the operator: they need to know
 * WHICH check refused the file, not merely that something did.
 */
export function validateBackup(value: unknown): ValidationResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return fail("The file is not a JSON object.");
  }
  const file = value as Record<string, unknown>;

  if (file.format !== BACKUP_FORMAT) {
    return fail(`This is not a Super Admin backup: expected format "${BACKUP_FORMAT}".`);
  }
  if (file.version !== BACKUP_VERSION) {
    return fail(
      `Unsupported backup version ${JSON.stringify(file.version)}. This build reads version ${BACKUP_VERSION}.`,
    );
  }
  if (typeof file.exportedAt !== "string" || Number.isNaN(Date.parse(file.exportedAt))) {
    return fail("The file has no readable exportedAt timestamp.");
  }

  let account: SuperAdminRecord | null = null;
  if (file.account !== null && file.account !== undefined) {
    if (!isSuperAdminRecord(file.account)) {
      return fail("The account record in the file is not a valid Super Admin record.");
    }
    const record = file.account as unknown as Record<string, unknown>;
    // Stricter than the store's own reader, on purpose. The store only has
    // to recognise a record it wrote; a restore has to guarantee the record
    // it writes can still be USED, and the password check compares against
    // `verifier` byte for byte. A record with a short or non-hex verifier
    // would be accepted by the store and then reject every password forever
    // - and a restore cannot be undone without the password it just broke.
    // So the fields that decide whether sign-in can ever work again are
    // checked to the same standard the crypto produces them at.
    if (typeof record.epoch !== "number" || !Number.isInteger(record.epoch) || record.epoch < 0) {
      return fail("The account record in the file has no usable session epoch.");
    }
    if (typeof record.verifier !== "string" || !/^[0-9a-f]{64}$/i.test(record.verifier)) {
      return fail(
        "The account record in the file does not carry a 64-character hex password verifier, " +
          "so restoring it would make the password unusable.",
      );
    }
    if (
      typeof record.clientSalt !== "string" ||
      record.clientSalt.length === 0 ||
      record.clientSalt.length > 256 ||
      typeof record.serverSalt !== "string" ||
      record.serverSalt.length === 0 ||
      record.serverSalt.length > 256
    ) {
      return fail("The account record in the file has a missing or oversized salt.");
    }
    for (const field of ["clientIterations", "serverIterations", "gen"] as const) {
      const value = record[field];
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > 10_000_000
      ) {
        return fail(`The account record in the file has an unusable ${field}.`);
      }
    }
    if (
      typeof record.createdAt !== "number" ||
      !Number.isFinite(record.createdAt) ||
      typeof record.updatedAt !== "number" ||
      !Number.isFinite(record.updatedAt)
    ) {
      return fail("The account record in the file has unreadable timestamps.");
    }
    account = file.account;
  }

  const audit = file.audit;
  if (audit === null || typeof audit !== "object" || Array.isArray(audit)) {
    return fail("The file has no audit section.");
  }
  const days = (audit as Record<string, unknown>).days;
  if (!Array.isArray(days)) {
    return fail("The file's audit section has no days array.");
  }
  if (days.length > MAX_BACKUP_DAYS) {
    return fail(`A backup may carry at most ${MAX_BACKUP_DAYS} days of activity; this one has ${days.length}.`);
  }

  const seen = new Set<string>();
  const outDays: BackupDay[] = [];
  let total = 0;

  for (const raw of days) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return fail("A day in the file is not an object.");
    }
    const day = (raw as Record<string, unknown>).day;
    if (typeof day !== "string" || !DAY_PATTERN.test(day) || Number.isNaN(Date.parse(day))) {
      return fail("A day in the file is not a UTC date in YYYY-MM-DD form.");
    }
    if (seen.has(day)) return fail(`The day ${day} appears twice in the file.`);
    seen.add(day);

    const events = (raw as Record<string, unknown>).events;
    if (!Array.isArray(events)) return fail(`Day ${day} has no events array.`);
    if (events.length > MAX_EVENTS_PER_DAY) {
      return fail(`Day ${day} carries ${events.length} events, more than the log's own cap of ${MAX_EVENTS_PER_DAY}.`);
    }
    if (total + events.length > MAX_BACKUP_EVENTS) {
      return fail(`The file carries more than ${MAX_BACKUP_EVENTS} events in total.`);
    }
    for (const event of events) {
      if (!isBackupEvent(event)) return fail(`Day ${day} holds an event that is not in the expected shape.`);
    }

    const dropped = (raw as Record<string, unknown>).dropped;
    if (dropped !== undefined && (!Number.isInteger(dropped) || (dropped as number) < 0)) {
      return fail(`Day ${day} has an invalid dropped count.`);
    }

    total += events.length;
    outDays.push(dropped === undefined ? { day, events: events as AuditEvent[] } : { day, events: events as AuditEvent[], dropped: dropped as number });
  }

  const auditRaw = audit as Record<string, unknown>;
  const corruptDays = typeof auditRaw.corruptDays === "number" ? auditRaw.corruptDays : 0;
  const truncated = auditRaw.truncated === true;

  return {
    ok: true,
    backup: {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: file.exportedAt,
      account,
      audit: { days: outDays, totalEvents: total, corruptDays, truncated },
    },
  };
}
