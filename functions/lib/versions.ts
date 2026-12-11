/* The patch file format, its ZIP validation and the version registry (phase 4).
 *
 * WHAT A PATCH IS HERE
 * The live site is published by pushing to git - a Pages Function cannot
 * rewrite the deployed files - so a "patch" in this panel is a real ZIP the
 * operator stages: its bytes are stored in KV, checksummed with SHA-256,
 * listed with its metadata, downloadable again, and can be marked as the
 * version the registry currently points at. Nothing about that is a
 * placeholder: the file is parsed, hashed, stored and served.
 *
 * The registry answers "which patch is current, and what was current
 * before it", which is what makes a version update and a rollback of that
 * update real operations on real state. Rolling the LIVE site back is a
 * separate, optional capability (functions/lib/deploy.ts) because it needs
 * a Cloudflare API token this project does not have by default.
 *
 * WHY VALIDATION IS STRICT
 * Uploaded bytes are untrusted even though a session uploaded them: the
 * file could be truncated, renamed, or be something else entirely. So:
 *   - the size cap is enforced before and after reading the body;
 *   - the file must actually be a ZIP (local header, end-of-central-
 *     directory record, and every central-directory record walked);
 *   - the entry count is capped, which also rejects ZIP64 sentinels
 *     (0xFFFF entries) rather than misreading them;
 *   - the SHA-256 is computed here, once, over the exact bytes stored, and
 *     re-checked on every download so a damaged value is refused instead of
 *     handed out.
 *
 * WHY THE NUMBERS ARE WHAT THEY ARE - MEASURED, 10 ms CPU BUDGET
 * Pages Functions on the free plan get 10 ms of CPU per request. Measured on
 * the build machine for a 2 MB body: multipart parse ~3.0 ms, SHA-256
 * ~2.6 ms, base64 encode ~0.5 ms, ZIP central-directory walk ~0.5 ms -
 * about 6.6 ms total, leaving margin for the rest of the handler. 4 MB would
 * be ~13 ms and would be killed, so MAX_PATCH_BYTES is 2 MB. The base64
 * step exists because KV values are strings: 2 MB becomes ~2.7 MB on the
 * wire, still far under KV's 25 MB per-value limit.
 *
 * STORAGE BUDGET
 * KV's free tier allows 1,000 writes a day. An upload costs at most three
 * (bytes, index, plus one delete when an old copy of the bytes is evicted)
 * and is rate-limited to five per hour per address, so the worst case is
 * 360 writes/day against that allowance. Bytes are kept for the newest
 * MAX_STORED_PATCHES patches; older entries stay in the index as metadata
 * with `stored: false` and the panel says so instead of offering a download
 * that would fail.
 */

import { sha256BytesHex } from "./crypto.ts";
import { requireStore, type KVLike } from "./store.ts";

/** Index of every patch ever staged: metadata only, newest first. */
export const PATCH_INDEX_KEY = "sa:patches";
/** The version registry: current pointer plus what it replaced. */
export const VERSIONS_KEY = "sa:versions";
/** Bytes of one patch, base64, written only while `stored` is true. */
export function patchDataKey(id: string): string {
  return `sa:patch:${id}`;
}

/** Largest patch accepted, from the measurement in the header. */
export const MAX_PATCH_BYTES = 2 * 1024 * 1024;
/** Entries a ZIP may declare; also the ZIP64 sentinel check. */
export const MAX_ZIP_ENTRIES = 2_000;
/** Metadata rows kept in the index. */
export const MAX_PATCHES = 50;
/** Copies of actual bytes kept in KV. */
export const MAX_STORED_PATCHES = 6;
/** Former "current" versions kept for rollback. */
export const MAX_HISTORY = 50;
/** A version label: printable, no spaces, bounded. */
export const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
/** A patch id is a UUID, as written by crypto.randomUUID(). */
export const PATCH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PatchRecord {
  v: 1;
  id: string;
  /** Sanitised file name (no path separators, bounded length). */
  name: string;
  bytes: number;
  sha256: string;
  entries: number;
  version: string;
  note?: string;
  uploadedAt: number;
  uploadedBy: string;
  /** True while the bytes themselves are still in KV. */
  stored: boolean;
}

export interface RegistryEntry {
  version: string;
  patchId: string | null;
  at: number;
  by: string;
}

export interface VersionRegistry {
  v: 1;
  current: RegistryEntry | null;
  /** What `current` was before the most recent change, newest first. */
  history: RegistryEntry[];
  updatedAt: number;
}

export function emptyRegistry(): VersionRegistry {
  return { v: 1, current: null, history: [], updatedAt: 0 };
}

/* ------------------------------------------------------------------ ZIP */

const LFH_SIG = 0x04034b50; // local file header
const CD_SIG = 0x02014b50; // central directory entry
const EOCD_SIG = 0x06054b50; // end of central directory
/** The EOCD may sit up to 65,535 bytes from the end (comment length). */
const EOCD_MAX_BACK = 65_557;

export type ZipCheck = { ok: true; entries: number } | { ok: false; reason: string };

function refuse(reason: string): ZipCheck {
  return { ok: false, reason };
}

/**
 * Check that `bytes` really are a ZIP, and count its entries.
 *
 * Only the headers are read - the archive is never decompressed, so a
 * compression bomb cannot cost anything here. The walk is bounded by
 * MAX_ZIP_ENTRIES and by the file's own length, so a crafted central
 * directory cannot loop or read past the end.
 */
export function validateZip(bytes: Uint8Array): ZipCheck {
  if (bytes.length < 22) return refuse("the file is too small to be a ZIP archive.");
  if (bytes.length > MAX_PATCH_BYTES) {
    return refuse(`the file is larger than the ${MAX_PATCH_BYTES / (1024 * 1024)} MB patch limit.`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const first = view.getUint32(0, true);
  if (first !== LFH_SIG && first !== EOCD_SIG) {
    return refuse("the file does not start with a ZIP header, so it is not a ZIP archive.");
  }

  let eocd = -1;
  const from = Math.max(0, bytes.length - EOCD_MAX_BACK);
  for (let i = bytes.length - 22; i >= from; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    return refuse("no end-of-central-directory record: the file is truncated or not a ZIP archive.");
  }

  const declared = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (declared > MAX_ZIP_ENTRIES) {
    return refuse(`the archive declares ${declared} entries; at most ${MAX_ZIP_ENTRIES} are accepted.`);
  }
  if (cdOffset + cdSize > eocd) {
    return refuse("the central directory points past the end of the file.");
  }

  let at = cdOffset;
  for (let i = 0; i < declared; i++) {
    if (at + 46 > cdOffset + cdSize) return refuse("the central directory ends earlier than it claims.");
    if (view.getUint32(at, true) !== CD_SIG) return refuse(`entry ${i + 1} is not a valid ZIP record.`);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    at += 46 + nameLen + extraLen + commentLen;
    if (at > cdOffset + cdSize) return refuse(`entry ${i + 1} runs past the end of the central directory.`);
  }

  return { ok: true, entries: declared };
}

/* ------------------------------------------------------------- base64 */

/** Bytes -> base64, chunked so a 2 MB buffer cannot overflow the stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** base64 -> bytes. Throws on anything that is not valid base64. */
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/* ----------------------------------------------------------- validation */

/** Strip anything path-shaped or absurd from an uploaded file name. */
export function sanitiseFileName(raw: unknown): string {
  const name = typeof raw === "string" ? raw : "";
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^\w.\- ]+/g, "_").trim();
  if (cleaned.length === 0) return "patch.zip";
  return cleaned.length > 64 ? cleaned.slice(0, 64) : cleaned;
}

/** A version label the registry can store, or null when it is not one. */
export function validVersionLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return VERSION_PATTERN.test(trimmed) ? trimmed : null;
}

/* ------------------------------------------------------------ KV access */

function parseIndex(raw: string): PatchRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Same rule as the account record: a value that is not JSON is evidence,
    // not an empty list - overwriting it would lose every staged patch.
    throw new Error("stored patch index is not valid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("stored patch index is not valid JSON");
  return parsed.filter(isPatchRecord).slice(0, MAX_PATCHES);
}

export function isPatchRecord(value: unknown): value is PatchRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.v === 1 &&
    typeof r.id === "string" &&
    PATCH_ID_PATTERN.test(r.id) &&
    typeof r.name === "string" &&
    typeof r.bytes === "number" &&
    typeof r.sha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(r.sha256) &&
    typeof r.entries === "number" &&
    typeof r.version === "string" &&
    VERSION_PATTERN.test(r.version) &&
    typeof r.uploadedAt === "number" &&
    typeof r.uploadedBy === "string" &&
    typeof r.stored === "boolean"
  );
}

/** The patch index, or `[]` when nothing has been staged yet. */
export async function loadPatchIndex(env: { ADMIN_STORE?: KVLike }): Promise<PatchRecord[]> {
  const raw = await requireStore(env).get(PATCH_INDEX_KEY);
  if (raw === null) return [];
  return parseIndex(raw);
}

export async function savePatchIndex(env: { ADMIN_STORE?: KVLike }, patches: PatchRecord[]): Promise<void> {
  await requireStore(env).put(PATCH_INDEX_KEY, JSON.stringify(patches.slice(0, MAX_PATCHES)));
}

/** The version registry, empty until the first patch is applied. */
export async function loadRegistry(env: { ADMIN_STORE?: KVLike }): Promise<VersionRegistry> {
  const raw = await requireStore(env).get(VERSIONS_KEY);
  if (raw === null) return emptyRegistry();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("stored version registry is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("stored version registry is not valid JSON");
  }
  const reg = parsed as Partial<VersionRegistry>;
  const history = Array.isArray(reg.history) ? reg.history.filter(isRegistryEntry).slice(0, MAX_HISTORY) : [];
  const current = isRegistryEntry(reg.current) ? reg.current : null;
  return {
    v: 1,
    current,
    history,
    updatedAt: typeof reg.updatedAt === "number" ? reg.updatedAt : 0,
  };
}

export function isRegistryEntry(value: unknown): value is RegistryEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.version === "string" &&
    VERSION_PATTERN.test(e.version) &&
    (e.patchId === null || typeof e.patchId === "string") &&
    typeof e.at === "number" &&
    typeof e.by === "string"
  );
}

export async function saveRegistry(env: { ADMIN_STORE?: KVLike }, registry: VersionRegistry): Promise<void> {
  await requireStore(env).put(VERSIONS_KEY, JSON.stringify(registry));
}

/** Hash the exact bytes that will be stored. */
export async function hashPatch(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return sha256BytesHex(bytes);
}
