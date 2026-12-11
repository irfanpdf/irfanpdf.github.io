/* Cloudflare Pages deployment facts, and rolling the live site back (phase 4).
 *
 * THIS CAPABILITY IS OPTIONAL BY DESIGN
 * The panel can show which deployment is live and offer a rollback only when
 * the project has been given a token that may do it. Without one, the
 * endpoints answer 503 `deploy_not_configured` naming the missing variables
 * and the panel shows that text instead of a button - there is no dead
 * control and no pretend rollback anywhere in this file.
 *
 * WHAT IS NEEDED, AND WHY THREE VALUES
 *   SUPER_ADMIN_DEPLOY_TOKEN            an API token with `Pages Write` on
 *                                       this project only (a token scoped
 *                                       wider than this is refused by us,
 *                                       not by luck);
 *   SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID   the 32-hex account id, because the
 *                                       API path is /accounts/{id}/...;
 *   SUPER_ADMIN_PAGES_PROJECT           the project name (lowercase letters,
 *                                       digits, hyphens), because the API
 *                                       path is /projects/{name}/...
 * None of them has a default: guessing an account or project from the URL
 * would be the kind of "probably fine" this panel does not ship. The
 * variables are read but never echoed back - only their NAMES appear in a
 * response, never their values.
 *
 * THE CALLS, FROM THE OFFICIAL REFERENCE
 *   GET  /accounts/{a}/pages/projects/{p}/deployments          (Pages Read)
 *   POST /accounts/{a}/pages/projects/{p}/deployments/{id}/rollback  (Pages Write)
 * The rollback call does not modify the source repository: it re-points
 * production at an earlier deployment's already-built artifact, which is
 * exactly what "roll back the live site" means here. The next push to main
 * deploys again on top of it.
 */

/** The three variables, all present or none usable. */
export interface DeployConfig {
  token: string;
  accountId: string;
  project: string;
}

export interface DeployEnv {
  SUPER_ADMIN_DEPLOY_TOKEN?: string;
  SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID?: string;
  SUPER_ADMIN_PAGES_PROJECT?: string;
}

const TOKEN_MIN_LENGTH = 20;
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/i;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Variable names that are missing or malformed, in provisioning order. */
export function missingDeployVars(env: DeployEnv): string[] {
  const missing: string[] = [];
  const token = env.SUPER_ADMIN_DEPLOY_TOKEN;
  if (typeof token !== "string" || token.length < TOKEN_MIN_LENGTH) missing.push("SUPER_ADMIN_DEPLOY_TOKEN");
  const accountId = env.SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID;
  if (typeof accountId !== "string" || !ACCOUNT_ID_PATTERN.test(accountId)) {
    missing.push("SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID");
  }
  const project = env.SUPER_ADMIN_PAGES_PROJECT;
  if (typeof project !== "string" || !PROJECT_PATTERN.test(project)) missing.push("SUPER_ADMIN_PAGES_PROJECT");
  return missing;
}

/** The configuration, or null when any part of it is absent. */
export function deployConfig(env: DeployEnv): DeployConfig | null {
  if (missingDeployVars(env).length > 0) return null;
  return {
    token: env.SUPER_ADMIN_DEPLOY_TOKEN as string,
    accountId: (env.SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID as string).toLowerCase(),
    project: env.SUPER_ADMIN_PAGES_PROJECT as string,
  };
}

/* --------------------------------------------------------------- client */

const API_BASE = "https://api.cloudflare.com/client/v4";
/** Outbound calls are bounded so a stalled API cannot hold the request open. */
const FETCH_TIMEOUT_MS = 8_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function defaultFetch(input: string, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}

let fetchImpl: FetchLike = defaultFetch;

/**
 * Test hook: substitute the outbound HTTP call, or restore the real one.
 *
 * The same pattern as resetRateLimits() in http.ts: production always uses
 * the real fetch, and the unit tests drive a fixture so no test ever talks
 * to Cloudflare. Not used by any endpoint.
 */
export function setDeployFetchForTests(fn: FetchLike | null): void {
  fetchImpl = fn ?? defaultFetch;
}

/** One deployment, reduced to the facts this panel shows. */
export interface DeploymentFact {
  id: string;
  shortId: string;
  environment: string;
  createdOn: string;
  status: string;
  commit: string | null;
  url: string | null;
}

function toFact(value: unknown): DeploymentFact | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const d = value as Record<string, unknown>;
  if (typeof d.id !== "string" || d.id.length === 0) return null;
  const stage = d.latest_stage as Record<string, unknown> | null | undefined;
  const trigger = d.deployment_trigger as Record<string, unknown> | null | undefined;
  const meta = (trigger?.metadata ?? null) as Record<string, unknown> | null;
  const commit = meta && typeof meta.commit_hash === "string" ? meta.commit_hash : null;
  return {
    id: d.id,
    shortId: typeof d.short_id === "string" ? d.short_id : d.id.slice(0, 8),
    environment: typeof d.environment === "string" ? d.environment : "preview",
    createdOn: typeof d.created_on === "string" ? d.created_on : "",
    status: stage && typeof stage.status === "string" ? stage.status : "unknown",
    commit,
    url: typeof d.url === "string" ? d.url : null,
  };
}

/** Cloudflare's error messages, joined. Never includes the token. */
function reasonFrom(status: number, payload: unknown): string {
  const body = payload as { errors?: { message?: unknown }[] } | null;
  const messages = Array.isArray(body?.errors)
    ? body.errors.map((e) => (typeof e?.message === "string" ? e.message : "")).filter((m) => m.length > 0)
    : [];
  if (messages.length > 0) return messages.slice(0, 3).join("; ");
  return `the Cloudflare API answered HTTP ${status}.`;
}

async function callCloudflare(
  config: DeployConfig,
  path: string,
  init: RequestInit = {},
): Promise<{ ok: true; payload: unknown } | { ok: false; reason: string }> {
  let res: Response;
  try {
    res = await fetchImpl(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A timeout and a DNS failure are reported as themselves; nothing here
    // can carry the token, because it is only ever a header we set.
    return { ok: false, reason: `the Cloudflare API could not be reached (${message}).` };
  }

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  const success = (payload as { success?: unknown } | null)?.success;
  if (!res.ok || success !== true) return { ok: false, reason: reasonFrom(res.status, payload) };
  return { ok: true, payload };
}

export type ListResult =
  | { ok: true; deployments: DeploymentFact[] }
  | { ok: false; reason: string };

/** The project's deployments, newest first, exactly as Cloudflare lists them. */
export async function listDeployments(config: DeployConfig): Promise<ListResult> {
  const call = await callCloudflare(config, `/accounts/${config.accountId}/pages/projects/${config.project}/deployments?per_page=25`);
  if (!call.ok) return call;
  const result = (call.payload as { result?: unknown } | null)?.result;
  if (!Array.isArray(result)) return { ok: false, reason: "the Cloudflare API returned no deployment list." };
  const deployments = result.map(toFact).filter((f): f is DeploymentFact => f !== null);
  return { ok: true, deployments };
}

/** Production deployments that finished successfully, newest first. */
export function productionDeployments(deployments: DeploymentFact[]): DeploymentFact[] {
  return deployments.filter((d) => d.environment === "production" && d.status === "success");
}

export type RollbackResult =
  | { ok: true; deployment: DeploymentFact | null; target: DeploymentFact }
  | { ok: false; reason: string };

/**
 * Point production at `target`, creating a new deployment from its artifact.
 *
 * The target is chosen by the caller from a list this module produced, so a
 * client-supplied id is never sent without first being seen in the project's
 * own deployment list.
 */
export async function rollbackDeployment(
  config: DeployConfig,
  target: DeploymentFact,
): Promise<RollbackResult> {
  const call = await callCloudflare(
    config,
    `/accounts/${config.accountId}/pages/projects/${config.project}/deployments/${target.id}/rollback`,
    { method: "POST", body: "{}" },
  );
  if (!call.ok) return call;
  return { ok: true, deployment: toFact((call.payload as { result?: unknown } | null)?.result), target };
}
