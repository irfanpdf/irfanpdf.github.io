/* POST /api/superadmin/patch (stage one) and GET /api/superadmin/patch?id=
 * (fetch it back).
 *
 * UPLOAD - multipart/form-data with three fields:
 *   file     the ZIP itself (required, .zip, <= MAX_PATCH_BYTES);
 *   version  a version label such as "1.8.1" (required, pattern-checked);
 *   note     free text, optional, bounded.
 *
 * The bytes are read once, checked as a real ZIP (functions/lib/versions.ts
 * walks the central directory - nothing is ever decompressed), hashed with
 * SHA-256 over exactly what will be stored, then written to KV together with
 * the index row. The response is the stored record, so what the panel shows
 * afterwards is what the server wrote, not what the browser hoped for.
 *
 * ORDER OF THE WRITES
 * Bytes first, index second: an index row is only ever written while the
 * bytes it points at are already there. If the index write then fails the
 * bytes are deleted again best-effort, leaving at worst one unreachable key
 * rather than a row that promises a download which cannot happen.
 *
 * EVICTION
 * At most MAX_STORED_PATCHES copies of actual bytes are kept, so KV usage
 * stays bounded without ever silently discarding a patch: the row stays in
 * the index with `stored: false`, and the panel says the bytes are gone
 * instead of offering a download that would 404.
 *
 * ONE ROW PER FILE NAME
 * Staging a name that is already listed replaces the older row rather than
 * adding a second copy of the same file: the list stays readable and the
 * 50-row cap is not burned by repeats. The exception is the row the version
 * registry points at - an upload never rewrites what "current" records, so
 * that name stages as a second row to be applied deliberately. Superseded
 * bytes are released only after the index has stopped referencing them.
 *
 * DOWNLOAD
 * Reads the index row, then the bytes, then RE-HASHES them and compares
 * against the recorded SHA-256 before sending anything: a value that does
 * not match its own checksum is refused with 500 rather than served. The
 * response is an attachment with `Cache-Control: no-store`.
 *
 * Access: both directions require a live session; uploads also require the
 * CSRF header. Anonymous callers get 401 before any of this runs.
 */

import {
  rateLimitResponse,
  requireAuth,
  requireCsrf,
  storeErrorResponse,
  type AdminEnv,
  type FnHandler,
} from "../../lib/admin.ts";
import { clientIp, json, jsonError, methodNotAllowed, rateLimit, securityHeaders } from "../../lib/http.ts";
import { recordAudit } from "../../lib/audit.ts";
import { sha256BytesHex } from "../../lib/crypto.ts";
import {
  MAX_PATCH_BYTES,
  MAX_PATCHES,
  MAX_STORED_PATCHES,
  PATCH_ID_PATTERN,
  base64ToBytes,
  bytesToBase64,
  hashPatch,
  loadPatchIndex,
  loadRegistry,
  patchDataKey,
  sanitiseFileName,
  savePatchIndex,
  validVersionLabel,
  validateZip,
  type PatchRecord,
  type VersionRegistry,
} from "../../lib/versions.ts";
import { requireStore } from "../../lib/store.ts";

const HOUR_MS = 60 * 60 * 1000;
const UPLOADS_PER_HOUR = 5;
const DOWNLOADS_PER_HOUR = 10;
const MAX_NOTE_LENGTH = 200;

function isFormFile(value: unknown): value is File {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as File).arrayBuffer === "function" &&
    typeof (value as File).name === "string"
  );
}

async function upload(request: Request, env: AdminEnv): Promise<Response> {
  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const refused = await requireCsrf(request, auth.session, env);
  if (refused) return refused;

  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`patch:upload:${ip}`, UPLOADS_PER_HOUR, HOUR_MS),
    "Too many patch uploads from this address. Wait an hour and try again.",
  );
  if (blocked) return blocked;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError(400, "bad_request", "Send the patch as multipart/form-data with a `file` field.");
  }

  const file = form.get("file");
  if (!isFormFile(file)) {
    return jsonError(400, "bad_request", "The request has no file to stage.");
  }

  const version = validVersionLabel(form.get("version"));
  if (version === null) {
    return jsonError(
      400,
      "bad_version",
      "Give the patch a version label of 1-32 characters: letters, digits, dot, plus, hyphen or underscore.",
    );
  }

  const name = sanitiseFileName(file.name);
  if (!name.toLowerCase().endsWith(".zip")) {
    return jsonError(400, "bad_zip", `Stage a .zip file; this one is called "${name}".`);
  }

  // Checked before reading the body as well as after: file.size is what the
  // parser already measured, the second check is on the bytes themselves.
  if (file.size > MAX_PATCH_BYTES) {
    return jsonError(
      413,
      "patch_too_large",
      `"${name}" is ${Math.ceil(file.size / 1024)} KB; a patch may be at most ${MAX_PATCH_BYTES / (1024 * 1024)} MB ` +
        `(that cap comes from the 10 ms CPU budget for hashing and encoding it).`,
    );
  }

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return jsonError(400, "bad_request", "The uploaded file could not be read.");
  }
  if (bytes.length > MAX_PATCH_BYTES) {
    return jsonError(413, "patch_too_large", `A patch may be at most ${MAX_PATCH_BYTES / (1024 * 1024)} MB.`);
  }

  const zip = validateZip(bytes);
  if (!zip.ok) return jsonError(400, "bad_zip", `"${name}" is not acceptable: ${zip.reason}`);

  const noteRaw = form.get("note");
  const note = typeof noteRaw === "string" && noteRaw.trim().length > 0 ? noteRaw.trim().slice(0, MAX_NOTE_LENGTH) : null;

  const sha256 = await hashPatch(bytes);
  const store = requireStore(env);

  let patches: PatchRecord[];
  try {
    patches = await loadPatchIndex(env);
  } catch (error) {
    return storeErrorResponse(error);
  }

  let registry: VersionRegistry;
  try {
    registry = await loadRegistry(env);
  } catch (error) {
    return storeErrorResponse(error);
  }
  const currentId = registry.current?.patchId ?? null;

  // ONE ROW PER FILE NAME.
  // Staging a name that is already listed replaces every older row carrying
  // it, so the panel cannot fill up with copies of the same file and the
  // row cap is not burned by repeats. The single exception is the row the
  // registry points at: an upload must never rewrite what "current" records,
  // so a name that matches the current patch stages as a second row the
  // operator applies deliberately. Superseded bytes are released only after
  // the index no longer references them (see below).
  const superseded = patches.filter((p) => p.name === name && p.id !== currentId);
  const supersededIds = new Set(superseded.map((p) => p.id));
  const kept = patches.filter((p) => !supersededIds.has(p.id));

  const record: PatchRecord = {
    v: 1,
    id: crypto.randomUUID(),
    name,
    bytes: bytes.length,
    sha256,
    entries: zip.entries,
    version,
    uploadedAt: Date.now(),
    uploadedBy: auth.session.sub,
    stored: true,
  };
  if (note) record.note = note;

  // Oldest stored copy first: the index is newest-first, so walk back.
  // Superseded rows do not count: their bytes are released below anyway.
  let evictedAt = -1;
  const storedCount = kept.filter((p) => p.stored).length;
  if (storedCount >= MAX_STORED_PATCHES) {
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].stored) {
        evictedAt = i;
        break;
      }
    }
  }

  const next = [record, ...kept].slice(0, MAX_PATCHES);

  // The row that loses its bytes must say so BEFORE it is written: an index
  // claiming `stored: true` for a key that is about to be deleted would
  // promise a download that cannot happen. The row itself survives (name,
  // size, SHA-256, version), which is what keeps the history complete.
  let evicted: PatchRecord | null = null;
  const shifted = evictedAt + 1; // the new record sits at the front of `next`
  if (evictedAt >= 0 && shifted < next.length) {
    evicted = next[shifted];
    next[shifted] = { ...evicted, stored: false };
  }
  try {
    await store.put(patchDataKey(record.id), bytesToBase64(bytes));
  } catch {
    return jsonError(500, "store_unavailable", "The patch bytes could not be written to the store. Nothing was recorded.");
  }
  try {
    await savePatchIndex(env, next);
  } catch (error) {
    // The row never landed, so take the bytes back out rather than leaving
    // a key nothing can reach. Best effort: a failure here is already a
    // failed request.
    try {
      await store.delete(patchDataKey(record.id));
    } catch {
      /* an unreachable key is harmless; the index stays the source of truth */
    }
    return storeErrorResponse(error);
  }
  if (evicted) {
    try {
      await store.delete(patchDataKey(evicted.id));
    } catch {
      /* the row already says stored:false, so the panel will not offer it */
    }
  }
  // Rows this upload replaced are gone from the index above, so their bytes
  // are unreachable either way; deleting them here is what keeps KV's quota
  // from being spent on copies nothing can list any more. Best effort, for
  // the same reason as the eviction: the index is already the truth.
  for (const old of superseded) {
    if (!old.stored) continue;
    try {
      await store.delete(patchDataKey(old.id));
    } catch {
      /* unreachable key; the row is already gone from the index */
    }
  }

  const replacedNote = superseded.length
    ? `; replaced ${superseded.length} earlier upload${superseded.length === 1 ? "" : "s"} of the same name`
    : "";
  await recordAudit(env, {
    type: "patch_uploaded",
    actor: auth.session.sub,
    ip,
    detail:
      `${record.name} as ${record.version}, ${Math.ceil(record.bytes / 1024)} KB, ` +
      `${record.entries} entr${record.entries === 1 ? "y" : "ies"}, sha256 ${sha256.slice(0, 12)}…` +
      (evicted ? `; bytes of ${evicted.name} released` : "") +
      replacedNote,
  });

  return json(
    { patch: record, evicted: evicted ? { id: evicted.id, name: evicted.name } : null, replaced: superseded.length },
    201,
  );
}

async function download(request: Request, env: AdminEnv): Promise<Response> {
  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`patch:download:${ip}`, DOWNLOADS_PER_HOUR, HOUR_MS),
    "Too many patch downloads from this address. Wait an hour and try again.",
  );
  if (blocked) return blocked;

  const id = new URL(request.url).searchParams.get("id");
  if (!id || !PATCH_ID_PATTERN.test(id)) {
    return jsonError(400, "bad_request", "Name the patch to download with ?id=<patch id>.");
  }

  let patches: PatchRecord[];
  try {
    patches = await loadPatchIndex(env);
  } catch (error) {
    return storeErrorResponse(error);
  }
  const record = patches.find((p) => p.id === id);
  if (!record) return jsonError(404, "patch_not_found", "No staged patch has that id.");
  if (!record.stored) {
    return jsonError(
      404,
      "patch_not_stored",
      `The bytes of "${record.name}" are no longer stored: only the newest ${MAX_STORED_PATCHES} copies are kept in KV, ` +
        `and this patch's metadata (name, size, SHA-256, version) is still recorded above.`,
    );
  }

  const store = requireStore(env);
  const encoded = await store.get(patchDataKey(record.id));
  if (encoded === null) {
    return jsonError(404, "patch_not_stored", `The stored bytes for "${record.name}" are gone; only its metadata remains.`);
  }

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base64ToBytes(encoded);
  } catch {
    bytes = new Uint8Array(0);
  }
  const intact = bytes.length === record.bytes && (await sha256BytesHex(bytes)) === record.sha256;
  if (!intact) {
    await recordAudit(env, {
      type: "patch_downloaded",
      actor: auth.session.sub,
      ip,
      detail: `${record.name} REFUSED: stored bytes no longer match the recorded SHA-256`,
    });
    return jsonError(
      500,
      "patch_corrupt",
      `The stored bytes for "${record.name}" no longer match the SHA-256 recorded when it was staged, so nothing ` +
        `was sent. Re-upload the patch to stage it again.`,
    );
  }

  await recordAudit(env, {
    type: "patch_downloaded",
    actor: auth.session.sub,
    ip,
    detail: `${record.name} ${record.version}, ${Math.ceil(record.bytes / 1024)} KB`,
  });

  const fileName = record.name.replace(/\s+/g, "-");
  return new Response(bytes, {
    status: 200,
    headers: {
      ...securityHeaders(),
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "X-Patch-SHA256": record.sha256,
    },
  });
}

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method === "POST") return upload(request, env);
  if (request.method === "GET") return download(request, env);
  return methodNotAllowed("GET, POST");
};
