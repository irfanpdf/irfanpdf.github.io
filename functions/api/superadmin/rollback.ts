/* POST /api/superadmin/rollback - roll the LIVE site back to an earlier
 * Cloudflare Pages deployment.
 *
 * Body: { deploymentId? } - optional; without it the target is the previous
 * successful production deployment, which is what the panel offers by
 * default.
 *
 * WHEN THIS EXISTS
 * Only when all three variables in functions/lib/deploy.ts are set:
 * SUPER_ADMIN_DEPLOY_TOKEN (API token with `Pages Write` on this project),
 * SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID and SUPER_ADMIN_PAGES_PROJECT. Without
 * them this answers 503 `deploy_not_configured` naming exactly what is
 * missing, and the panel shows that text instead of a button. Nothing here
 * pretends: no button, no "rolled back" message, no silent no-op.
 *
 * WHAT A ROLLBACK DOES
 * It asks Cloudflare to re-point production at an earlier deployment's
 * already-built artifact (POST .../deployments/{id}/rollback, `Pages Write`).
 * The repository is untouched - the next push to main deploys again on top
 * - and Cloudflare creates a NEW deployment for the rolled-back state, so
 * the history keeps both.
 *
 * THE TARGET IS CHOSEN SERVER-SIDE
 * The id in the request body is only ever accepted after it has been seen
 * in this project's own deployment list, filtered to successful production
 * deployments: a client cannot name an arbitrary id, a preview deployment,
 * or the deployment that is already live (that answers 409).
 *
 * ORDER
 * session -> CSRF -> configuration -> rate limit -> body -> list -> rollback.
 * The configuration check sits before the rate limit on purpose: an
 * unconfigured project should answer its own clear 503 rather than spending
 * someone's allowance, and it never reaches Cloudflare either way.
 *
 * Both outcomes are recorded: `deployment_rolled_back` on success and
 * `deployment_rollback_failed` with Cloudflare's own reason when the API
 * refuses. The token itself never appears in a response or a log entry.
 */

import { rateLimitResponse, requireAuth, requireCsrf, type FnHandler } from "../../lib/admin.ts";
import { clientIp, json, jsonError, methodNotAllowed, rateLimit, readJsonBody } from "../../lib/http.ts";
import { recordAudit } from "../../lib/audit.ts";
import { deployConfig, listDeployments, missingDeployVars, productionDeployments, rollbackDeployment } from "../../lib/deploy.ts";

const WINDOW_MS = 15 * 60 * 1000;
const ROLLBACKS_PER_WINDOW = 3;
const MAX_BODY_BYTES = 2_048;

interface RollbackBody {
  deploymentId?: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "POST") return methodNotAllowed("POST");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const refused = await requireCsrf(request, auth.session, env);
  if (refused) return refused;

  const missing = missingDeployVars(env);
  if (missing.length > 0) {
    return jsonError(
      503,
      "deploy_not_configured",
      `Rolling the live site back needs ${missing.join(", ")} set on this Pages project ` +
        `(Settings > Variables and Secrets). Until then this panel offers no rollback button, and this ` +
        `endpoint refuses rather than pretending. The token needs only \`Pages Write\` on this project.`,
    );
  }

  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`deploy:rollback:${ip}`, ROLLBACKS_PER_WINDOW, WINDOW_MS),
    "Too many rollback attempts from this address. Wait a quarter of an hour and try again.",
  );
  if (blocked) {
    await recordAudit(env, {
      type: "login_rate_limited",
      actor: auth.session.sub,
      ip,
      detail: "live-site rollback attempt limit reached",
    });
    return blocked;
  }

  const parsed = await readJsonBody<RollbackBody>(request, MAX_BODY_BYTES);
  if (parsed === null) return jsonError(400, "bad_request", "Expected { deploymentId? } as a JSON object.");
  const requested = parsed.deploymentId;
  if (requested !== undefined && (typeof requested !== "string" || !UUID_PATTERN.test(requested))) {
    return jsonError(400, "bad_deployment", "deploymentId must be one of the project's deployment ids, or left out.");
  }

  // Safe: the missingDeployVars() check above already proved all three
  // variables are present and well-formed, which is deployConfig()'s test.
  const config = deployConfig(env)!;

  const listed = await listDeployments(config);
  if (!listed.ok) {
    await recordAudit(env, {
      type: "deployment_rollback_failed",
      actor: auth.session.sub,
      ip,
      detail: `could not list deployments: ${listed.reason}`.slice(0, 160),
    });
    return jsonError(502, "deploy_api_failed", `The Cloudflare API could not be reached: ${listed.reason}`);
  }

  const production = productionDeployments(listed.deployments);
  const current = production[0];
  if (!current) {
    return jsonError(
      409,
      "nothing_to_roll_back",
      "This project has no successful production deployment to roll back from.",
    );
  }

  let target;
  if (typeof requested === "string") {
    target = production.find((d) => d.id === requested);
    if (!target) {
      return jsonError(
        400,
        "deployment_not_found",
        "That id is not one of this project's successful production deployments, so it will not be used.",
      );
    }
  } else {
    target = production[1];
    if (!target) {
      return jsonError(
        409,
        "nothing_to_roll_back",
        "There is only one successful production deployment, so there is nothing earlier to return to.",
      );
    }
  }

  if (target.id === current.id) {
    return jsonError(409, "nothing_to_roll_back", "That deployment is already the live one.");
  }

  const result = await rollbackDeployment(config, target);
  if (!result.ok) {
    await recordAudit(env, {
      type: "deployment_rollback_failed",
      actor: auth.session.sub,
      ip,
      detail: `rollback to ${target.shortId} refused: ${result.reason}`.slice(0, 160),
    });
    return jsonError(502, "deploy_api_failed", `Cloudflare refused the rollback: ${result.reason}`);
  }

  await recordAudit(env, {
    type: "deployment_rolled_back",
    actor: auth.session.sub,
    ip,
    detail:
      `live site: ${current.shortId} -> ${target.shortId}` +
      (target.commit ? `, commit ${target.commit.slice(0, 7)}` : "") +
      (result.deployment ? `, new deployment ${result.deployment.shortId}` : ""),
  });

  return json({
    ok: true,
    from: current,
    to: target,
    deployment: result.deployment,
  });
};
