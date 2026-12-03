import "server-only";
// The 17track automatic check of self-booked tracking (17track plan rev 4,
// R4-4 registration, R4-5 cron, R4-8 handoff without credentials). NOT
// "use server": nothing here may be a browser-callable endpoint.
//
// An attempt is the cron's while `auto_check` (set at submit: the option has
// a proven 17track key, the token was configured, and the submit-time verdict
// was unreadable). Every write here is by attempt id AND that ownership
// (`auto_check AND state = 'submitted'`), through lib/selfTracking.ts's
// writers, so ops deciding first always wins and a lookup of an old attempt
// can never stamp a newer one. The cron never rejects: a number it cannot
// verify is handed to ops (`auto_check = false` + an alert, one statement).
//
// Primitives: 17track's official API v2.4 (lib/carrierLookup), the F4
// attempt CAS and its approve effect (lib/selfTracking), the transactional
// ops-alert outbox, Vercel cron, the lifecycle's post-commit dispatch/wake
// with recovery behind it (lib/lifecycle/recovery.ts).
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { Budget } from "@/lib/budget";
import { carrierById } from "@/lib/carriers";
import { track17Register, track17Number, type Track17Number } from "@/lib/carrierLookup";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { handOffAttempt, markAttemptRegistered, toConfirmAlert, type AttemptFacts } from "@/lib/selfTracking";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** An attempt the cron owns, with what its alerts name. */
export type OwnedAttempt = AttemptFacts & {
  carrierOption: string | null;
  registeredAt: string | null;
  autoUntil: string | null;
  lastVerdict: string | null;
};

/** The cron's attempts matching `where`, in `order`, at most `limit`. */
export async function ownedAttempts(where: ReturnType<typeof sql>, order: ReturnType<typeof sql>, limit: number, dashboardLink: string): Promise<OwnedAttempt[]> {
  return rowsOf(
    await readQuery(sql`
      SELECT t.id, t.locator, t.carrier, t.carrier_option, t.carrier_url, t.registered_at, t.auto_until, t.last_verdict,
             sh.submission_id, o.id AS order_id, o.order_number, o.email
        FROM tracking_attempts t
        JOIN return_shipments sh ON sh.id = t.shipment_id
        JOIN orders o ON o.id = sh.order_id
       WHERE t.auto_check AND t.state = 'submitted' AND ${where}
       ORDER BY ${order}
       LIMIT ${limit}`)
  ).map((r) => ({
    orderId: String(r.order_id),
    submissionId: String(r.submission_id),
    attemptId: String(r.id),
    orderNumber: String(r.order_number),
    email: r.email ?? null,
    carrier: String(r.carrier),
    number: String(r.locator),
    carrierUrl: String(r.carrier_url),
    dashboardLink,
    carrierOption: r.carrier_option ?? null,
    registeredAt: r.registered_at ? new Date(r.registered_at).toISOString() : null,
    autoUntil: r.auto_until ? new Date(r.auto_until).toISOString() : null,
    lastVerdict: r.last_verdict ?? null,
  }));
}

/** The 17track request for an attempt: its stored option's proven key (never re-derived from `carrier`). */
export function requestFor(a: Pick<OwnedAttempt, "carrierOption" | "number">): Track17Number | null {
  const option = a.carrierOption ? carrierById(a.carrierOption) : null;
  return option ? track17Number(option, a.number) : null;
}

export type RegistrationReport = {
  registered: string[];
  failed: Array<{ attempt: string; failure: string }>;
  /** 17track answered 429, or is not configured here: nothing was decided, the cron retries. */
  deferred: "rate-limited" | "disabled" | null;
};

/**
 * R4-4: register the attempts' numbers with 17track (one request, ≤ 40).
 * Accepted or already registered → `registered_at`. Any refusal (quota, 401,
 * -18010019, another code, timeout, a body we do not recognise) → handed to
 * ops: `auto_check = false`, `last_verdict = 'register-failed:<class>'`, alert
 * `self-tracking-to-confirm:<attempt>` — one statement. HTTP 429 and a missing
 * token decide nothing: the cron retries (and its R4-8 step hands off when
 * there is no token); the attempt's 72 h deadline bounds the wait.
 */
export async function registerAttempts(
  attempts: readonly OwnedAttempt[],
  mint: (orderId: string) => VerifiedOrderId,
  budget: Budget
): Promise<RegistrationReport> {
  const report: RegistrationReport = { registered: [], failed: [], deferred: null };
  const handOff = async (a: OwnedAttempt, failure: string) => {
    if (await handOffAttempt(mint(a.orderId), a.attemptId, `register-failed:${failure}`, toConfirmAlert(a, `17track could not register the number (${failure})`))) {
      report.failed.push({ attempt: a.attemptId, failure });
    }
  };
  const asked: Array<{ attempt: OwnedAttempt; request: Track17Number }> = [];
  for (const attempt of attempts) {
    const request = requestFor(attempt);
    if (request) asked.push({ attempt, request });
    else await handOff(attempt, "no-proven-key");
  }
  if (asked.length === 0) return report;
  const answer = await track17Register(asked.map((a) => a.request), budget.call("17track register"));
  if (answer.kind === "rate-limited" || answer.kind === "disabled") {
    report.deferred = answer.kind;
    return report;
  }
  for (const [i, { attempt }] of asked.entries()) {
    const outcome = answer.kind === "answered" ? answer.outcomes[i] : { registered: false as const, failure: answer.failure };
    if (outcome.registered) {
      if (await markAttemptRegistered(mint(attempt.orderId), attempt.attemptId)) report.registered.push(attempt.attemptId);
    } else {
      await handOff(attempt, outcome.failure);
    }
  }
  return report;
}
