import "server-only";
// The one cron credential check (F1 spec §6). Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET`. An unset secret refuses every request,
// so a missing env var never opens the job to the internet.
import { bearerMatches } from "./bearer";

/** True when the request carries exactly `Bearer $CRON_SECRET`. Constant-time. */
export function verifyCronRequest(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return bearerMatches(req, secret);
}
