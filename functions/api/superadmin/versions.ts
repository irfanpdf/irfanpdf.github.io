/* GET /api/superadmin/versions - everything the versions panel displays.
 *
 * Four groups of facts, none of them invented:
 *
 *   runtime  the commit, branch and URL Cloudflare injected into this
 *            deployment (CF_PAGES_COMMIT_SHA / CF_PAGES_BRANCH /
 *            CF_PAGES_URL - build-time values that are also present at
 *            runtime). Absent locally, reported as null rather than guessed.
 *   registry the version the registry currently points at and what it
 *            replaced - written only by POST /api/superadmin/version.
 *   patches  every patch staged so far: name, size, SHA-256, entry count,
 *            version label, who uploaded it, and whether its bytes are still
 *            stored in KV.
 *   deploy   whether live rollback is configured (names of missing variables
 *            only, never values), and - when it is - the project's own
 *            production deployments as Cloudflare reports them.
 *
 * The last group costs one outbound API call per load when configured, so
 * this route is rate-limited like the other reads; when it is not
 * configured, or the call fails, the panel shows that fact instead of
 * buttons that could not work.
 *
 * Access: requires a live session (requireAuth); anonymous callers get 401.
 */

import { rateLimitResponse, requireAuth, storeErrorResponse, type AdminEnv, type FnHandler } from "../../lib/admin.ts";
import { clientIp, json, methodNotAllowed, rateLimit } from "../../lib/http.ts";
import { loadPatchIndex, loadRegistry, MAX_HISTORY, MAX_PATCH_BYTES, MAX_PATCHES, MAX_STORED_PATCHES, MAX_ZIP_ENTRIES } from "../../lib/versions.ts";
import { deployConfig, listDeployments, missingDeployVars, productionDeployments, type DeploymentFact } from "../../lib/deploy.ts";

const WINDOW_MS = 10 * 60 * 1000;
const READS_PER_WINDOW = 30;

/** The deploy block, shaped the same whether configured or not. */
type DeployBlock =
  | { configured: false; missing: string[] }
  | {
      configured: true;
      missing: [];
      reachable: boolean;
      error: string | null;
      current: DeploymentFact | null;
      previous: DeploymentFact | null;
      production: DeploymentFact[];
    };

async function deployBlock(env: AdminEnv): Promise<DeployBlock> {
  const missing = missingDeployVars(env);
  if (missing.length > 0) return { configured: false, missing };

  // Safe: missingDeployVars() above already proved all three variables are
  // present and well-formed, which is exactly the condition deployConfig()
  // checks - it returns null only when one is missing.
  const config = deployConfig(env)!;

  const listed = await listDeployments(config);
  if (!listed.ok) {
    return { configured: true, missing: [], reachable: false, error: listed.reason, current: null, previous: null, production: [] };
  }
  const production = productionDeployments(listed.deployments);
  return {
    configured: true,
    missing: [],
    reachable: true,
    error: null,
    current: production[0] ?? null,
    previous: production[1] ?? null,
    production,
  };
}

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "GET") return methodNotAllowed("GET");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`versions:${ip}`, READS_PER_WINDOW, WINDOW_MS),
    "Too many requests from this address. Wait a few minutes and try again.",
  );
  if (blocked) return blocked;

  let patches;
  let registry;
  try {
    patches = await loadPatchIndex(env);
    registry = await loadRegistry(env);
  } catch (error) {
    return storeErrorResponse(error);
  }

  const deploy = await deployBlock(env);

  return json({
    runtime: {
      commit: env.CF_PAGES_COMMIT_SHA ?? null,
      branch: env.CF_PAGES_BRANCH ?? null,
      url: env.CF_PAGES_URL ?? null,
    },
    registry,
    patches,
    deploy,
    limits: {
      maxPatchBytes: MAX_PATCH_BYTES,
      maxZipEntries: MAX_ZIP_ENTRIES,
      maxPatches: MAX_PATCHES,
      maxStoredPatches: MAX_STORED_PATCHES,
      maxHistory: MAX_HISTORY,
    },
    generatedAt: new Date().toISOString(),
  });
};
