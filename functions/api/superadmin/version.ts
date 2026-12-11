/* POST /api/superadmin/version - move the version registry's pointer.
 *
 * Body: { action: "apply" | "rollback", patchId? }
 *
 * `apply` marks a STAGED PATCH as the version the registry currently points
 * at. The version label always comes from the patch record the server
 * stored, never from the request body, so a client cannot invent a version
 * string: what the registry says is what was uploaded and hashed.
 *
 * `rollback` moves the pointer back to what it was before the last change.
 * Both directions are real writes to real state and both are recorded in the
 * activity log, because "which version is current, and what did it replace"
 * is exactly the question an audit log exists to answer.
 *
 * WHAT THIS IS NOT
 * It does not publish anything. The live site is built and deployed by
 * pushing to git (or by a Cloudflare deployment rollback, which is the
 * separate optional capability in rollback.ts). This registry is the panel's
 * own record of staged patches and which one is current - honest about its
 * scope rather than claiming a deploy it cannot perform.
 *
 * Access: session + CSRF; anonymous callers get 401 before anything runs.
 */

import { rateLimitResponse, requireAuth, requireCsrf, storeErrorResponse, type FnHandler } from "../../lib/admin.ts";
import { clientIp, json, jsonError, methodNotAllowed, rateLimit, readJsonBody } from "../../lib/http.ts";
import { recordAudit } from "../../lib/audit.ts";
import {
  MAX_HISTORY,
  PATCH_ID_PATTERN,
  loadPatchIndex,
  loadRegistry,
  saveRegistry,
  type RegistryEntry,
  type VersionRegistry,
} from "../../lib/versions.ts";

const WINDOW_MS = 10 * 60 * 1000;
const CHANGES_PER_WINDOW = 10;
const MAX_BODY_BYTES = 2_048;

interface VersionBody {
  action?: unknown;
  patchId?: unknown;
}

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "POST") return methodNotAllowed("POST");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const refused = await requireCsrf(request, auth.session, env);
  if (refused) return refused;

  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`version:${ip}`, CHANGES_PER_WINDOW, WINDOW_MS),
    "Too many version changes from this address. Wait a few minutes and try again.",
  );
  if (blocked) return blocked;

  const parsed = await readJsonBody<VersionBody>(request, MAX_BODY_BYTES);
  if (parsed === null) return jsonError(400, "bad_request", "Expected { action: \"apply\" | \"rollback\", patchId? } as JSON.");
  const { action, patchId } = parsed;
  if (action !== "apply" && action !== "rollback") {
    return jsonError(400, "bad_action", "action must be \"apply\" or \"rollback\".");
  }

  let registry: VersionRegistry;
  try {
    registry = await loadRegistry(env);
  } catch (error) {
    return storeErrorResponse(error);
  }

  const now = Date.now();

  if (action === "rollback") {
    const target = registry.history[0];
    if (!registry.current || !target) {
      return jsonError(409, "nothing_to_roll_back", "The registry has no earlier version to go back to.");
    }

    // Swap: what we are leaving becomes the newest history row, so the
    // operation is reversible in the other direction without a second store.
    const history: RegistryEntry[] = [registry.current, ...registry.history.slice(1)].slice(0, MAX_HISTORY);
    const current: RegistryEntry = { version: target.version, patchId: target.patchId, at: now, by: auth.session.sub };
    const next: VersionRegistry = { v: 1, current, history, updatedAt: now };

    try {
      await saveRegistry(env, next);
    } catch (error) {
      return storeErrorResponse(error);
    }

    await recordAudit(env, {
      type: "version_changed",
      actor: auth.session.sub,
      ip,
      detail: `rolled back: ${registry.current.version} -> ${current.version}`,
    });

    return json({ registry: next, from: registry.current, to: current });
  }

  /* action === "apply" */
  if (typeof patchId !== "string" || !PATCH_ID_PATTERN.test(patchId)) {
    return jsonError(400, "bad_patch", "Name the staged patch to apply with patchId.");
  }

  let patches;
  try {
    patches = await loadPatchIndex(env);
  } catch (error) {
    return storeErrorResponse(error);
  }
  const record = patches.find((p) => p.id === patchId);
  if (!record) return jsonError(404, "patch_not_found", "No staged patch has that id.");

  if (registry.current && registry.current.patchId === record.id) {
    return jsonError(409, "already_current", `"${record.version}" is already the current version.`);
  }

  const history: RegistryEntry[] = registry.current
    ? [registry.current, ...registry.history].slice(0, MAX_HISTORY)
    : registry.history;
  const current: RegistryEntry = { version: record.version, patchId: record.id, at: now, by: auth.session.sub };
  const next: VersionRegistry = { v: 1, current, history, updatedAt: now };

  try {
    await saveRegistry(env, next);
  } catch (error) {
    return storeErrorResponse(error);
  }

  await recordAudit(env, {
    type: "version_changed",
    actor: auth.session.sub,
    ip,
    detail:
      `applied ${record.name} as ${record.version}` +
      (registry.current ? ` (was ${registry.current.version})` : " (registry was empty)"),
  });

  return json({ registry: next, from: registry.current, to: current });
};
