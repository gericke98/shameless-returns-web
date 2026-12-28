import "server-only";
// The one constant-time `Authorization: Bearer <secret>` comparison, shared by
// every inbound credential that is a shared secret: the cron jobs
// (lib/server/cron.ts, CRON_SECRET) and the returns gateway
// (lib/server/gateway.ts, GATEWAY_SECRET). Each caller owns its own secret and
// what an unset one means; this only compares.
import { createHash, timingSafeEqual } from "crypto";

const digest = (value: string) => createHash("sha256").update(value).digest();

/** True when the request carries exactly `Bearer <secret>`. Constant-time. */
export function bearerMatches(req: Request, secret: string): boolean {
  const sent = req.headers.get("authorization") ?? "";
  // Compare fixed-length digests: `timingSafeEqual` needs equal lengths, and
  // hashing first means the length of the secret leaks nothing either.
  return timingSafeEqual(digest(sent), digest(`Bearer ${secret}`));
}
