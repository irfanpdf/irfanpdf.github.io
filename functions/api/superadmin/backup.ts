/* GET /api/superadmin/backup - export the Super Admin state as a file.
 *
 * WHAT IS IN THE FILE
 *   - the account record, including the server-wrapped password verifier.
 *     This is deliberate: the whole point of a backup is that the one copy of
 *     the credential survives losing the KV namespace. It also means the file
 *     must be guarded like the password itself - anyone holding it can test
 *     password guesses offline at the stored iteration cost. The panel says
 *     so next to the download button rather than leaving it implicit.
 *   - the activity log, newest days first, up to MAX_BACKUP_EVENTS events.
 *     Older days stay in KV untouched; when the budget runs out the file says
 *     `truncated: true` instead of pretending it has everything.
 *
 * WHAT IS NOT IN THE FILE
 * The site itself. It is a static export in git - the repository IS its
 * backup - so copying it here would be theatre.
 *
 * ACCESS AND COST
 *   - session required (401 otherwise), GET only (405 otherwise);
 *   - 10 downloads per address per hour, because each one costs up to 40 KV
 *     reads plus one audit write, and KV's free tier is 1,000 writes/day;
 *   - `Cache-Control: no-store` and a Content-Disposition attachment, so the
 *     response is a download and never a cached copy of the verifier;
 *   - recorded in the activity log as `backup_created`, with the size and
 *     day count but nothing secret.
 */

import { rateLimitResponse, requireAuth, storeErrorResponse, type FnHandler } from "../../lib/admin.ts";
import { clientIp, methodNotAllowed, rateLimit, securityHeaders } from "../../lib/http.ts";
import { collectAuditForBackup, recordAudit } from "../../lib/audit.ts";
import { BACKUP_FORMAT, BACKUP_VERSION, type BackupFile } from "../../lib/backup.ts";

const HOUR_MS = 60 * 60 * 1000;
const DOWNLOADS_PER_HOUR = 10;

export const onRequest: FnHandler = async ({ request, env }) => {
  if (request.method !== "GET") return methodNotAllowed("GET");

  const auth = await requireAuth(request, env);
  if (!auth.ok) return auth.response;

  const ip = clientIp(request);
  const blocked = rateLimitResponse(
    rateLimit(`backup:${ip}`, DOWNLOADS_PER_HOUR, HOUR_MS),
    "Too many backup downloads from this address. Wait a while and try again.",
  );
  if (blocked) return blocked;

  let file: BackupFile;
  let payload: string;
  try {
    const audit = await collectAuditForBackup(env);
    file = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      account: auth.account,
      audit,
    };
    // Stringified once, here, so the byte count in the audit entry is the
    // size of exactly what is being sent - not a second measurement.
    payload = JSON.stringify(file);
  } catch (error) {
    return storeErrorResponse(error);
  }

  await recordAudit(env, {
    type: "backup_created",
    actor: auth.session.sub,
    ip,
    detail:
      `${file.audit.days.length} day(s), ${file.audit.totalEvents} event(s), ` +
      `${Math.ceil(payload.length / 1024)} KB` +
      (file.audit.truncated ? ", truncated to the newest events" : "") +
      (file.audit.corruptDays > 0 ? `, ${file.audit.corruptDays} unreadable day(s) skipped` : ""),
  });

  const day = file.exportedAt.slice(0, 10);
  return new Response(payload, {
    status: 200,
    headers: {
      ...securityHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="irfanpdf-superadmin-backup-${day}.json"`,
    },
  });
};
