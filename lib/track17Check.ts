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
import type { OpsAlert } from "@/db/opsAlertInsert";
import { TRACK17_BATCH, track17Register, track17Number, track17TrackInfo, type Track17Number } from "@/lib/carrierLookup";
import { startEffectDispatch, wakeLifecycle } from "@/lib/lifecycle/run";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { dashboardLinkForAlert, track17Configured } from "@/lib/server/serviceEnv";
import {
  AUTO_CHECK_WINDOW,
  confirmTrackingAttempt,
  handOffAttempt,
  inUseAlert,
  markAttemptRegistered,
  stampAttemptCheck,
  toConfirmAlert,
  type AttemptFacts,
} from "@/lib/selfTracking";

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

/** 17track's documented limit is 3 requests per second per account: the cron's two requests are spaced. */
const REQUEST_SPACING_MS = 400;
/** The expiry and no-token handoffs' page (each attempt is its own statement). */
const HANDOFF_PAGE = 200;

/** R4-10: the cron's ownership ends at `auto_until`; past it the attempt is ops' (step 1), never decided. */
const OVERDUE = sql`t.auto_until <= now()`;
const IN_WINDOW = sql`t.auto_until > now()`;

/** R4-5 step 1: the cron could not verify the number in its window — ops' (`self-tracking-unverified:<attempt>`). */
export function unverifiedAlert(a: OwnedAttempt): OpsAlert {
  return {
    dedupeKey: `self-tracking-unverified:${a.attemptId}`,
    subject: `[returns] SELF TRACKING NOT VERIFIED AUTOMATICALLY — ${a.orderNumber}`,
    body: [
      `17track did not confirm this tracking number within ${AUTO_CHECK_WINDOW}.`,
      `It is saved but NOT sent to the warehouse until someone confirms it.`,
      ``,
      `Order:      ${a.orderNumber} (id ${a.orderId})`,
      `Submission: ${a.submissionId}`,
      `Attempt:    ${a.attemptId}`,
      `Customer:   ${a.email ?? "(no email)"}`,
      `Carrier:    ${a.carrier}`,
      `Tracking:   ${a.number}`,
      `Link:       ${a.carrierUrl}`,
      `Last check: ${a.lastVerdict ?? "never read"}`,
      ``,
      `Open the link. If the parcel is real, Confirm it in the dashboard;`,
      `otherwise Reject it and the customer is asked for the right number:`,
      a.dashboardLink,
    ].join("\n"),
  };
}

export type Track17CheckReport = {
  /** No TRACK17_TOKEN here: every attempt the cron owned was handed to ops (R4-8). */
  disabled: boolean;
  expired: string[];
  /** R4-10: attempts past their deadline still the cron's after this run (budget, or an error): alerted hourly. */
  expiryBacklog: number;
  handedOff: string[];
  registration: RegistrationReport | null;
  verified: string[];
  inUse: string[];
  unknown: string[];
  unreadable: string[];
  notPending: string[];
  /** 17track answered 429 to the lookup: the step ended, the next run retries. */
  rateLimited: boolean;
  lookupFailed: string | null;
  budgetExhausted: boolean;
  errors: Array<{ attempt: string; error: string }>;
};

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * `/api/cron/tracking-verify` (R4-5, every 2 h). Steps, each bounded by the
 * one budget:
 *   1. expiry — every owned attempt past `auto_until` → ops
 *      (`last_verdict = 'expired'`, alert `self-tracking-unverified:<attempt>`),
 *      first and whatever else happens, in pages of 200 while the budget
 *      lasts; what is left is reported (`expiryBacklog`) and alerted hourly.
 *      R4-10: the deadline is ALSO enforced where the cron decides — its
 *      confirmation hands off, in the same statement, an attempt whose
 *      deadline passed meanwhile — and steps 2 and 3 only read attempts
 *      inside their window;
 *   R4-8. no token — every owned attempt → ops (`'disabled'`, alert
 *      `self-tracking-to-confirm:<attempt>`), and nothing is sent to 17track;
 *   2. registration of the owned attempts not registered yet (≤ 40, one request);
 *   3. lookup — ≤ 40 registered attempts, oldest-checked first, one
 *      `gettrackinfo`: verified → the cron's confirmation (then the approval is
 *      dispatched and the run woken, after the commit; recovery covers a
 *      crash); unknown → ops; unreadable → stamped. HTTP 429 ends the step.
 * A duplicate delivery is harmless: every write is a CAS on ownership.
 * `mint` is the route's per-order credential (F1 boundary, as lifecycle recovery).
 */
export async function runTrack17Check(
  mint: (orderId: string) => VerifiedOrderId,
  budget: Budget,
  options: { sleep?: (ms: number) => Promise<void> } = {}
): Promise<Track17CheckReport> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const link = dashboardLinkForAlert();
  const report: Track17CheckReport = {
    disabled: false,
    expired: [],
    expiryBacklog: 0,
    handedOff: [],
    registration: null,
    verified: [],
    inUse: [],
    unknown: [],
    unreadable: [],
    notPending: [],
    rateLimited: false,
    lookupFailed: null,
    budgetExhausted: false,
    errors: [],
  };
  const each = async (attempts: OwnedAttempt[], act: (a: OwnedAttempt) => Promise<void>) => {
    for (const a of attempts) {
      if (budget.exhausted()) {
        report.budgetExhausted = true;
        return false;
      }
      try {
        await act(a);
      } catch (error) {
        report.errors.push({ attempt: a.attemptId, error: describe(error) });
      }
    }
    return true;
  };

  // 1. Expiry, before and regardless of the token (R4-8), drained page by
  // page while the budget lasts (R4-10). The pages are keyed by the last
  // attempt's id, so an attempt whose handoff failed is not read twice.
  let after: string | null = null;
  for (;;) {
    const from: ReturnType<typeof sql> = after
      ? sql`(t.auto_until, t.id) > ((SELECT auto_until FROM tracking_attempts WHERE id = ${after}::uuid), ${after}::uuid)`
      : sql`true`;
    const page = await ownedAttempts(sql`${OVERDUE} AND ${from}`, sql`t.auto_until, t.id`, HANDOFF_PAGE, link);
    const drained = await each(page, async (a) => {
      if (await handOffAttempt(mint(a.orderId), a.attemptId, "expired", unverifiedAlert(a), false)) report.expired.push(a.attemptId);
    });
    if (!drained || page.length < HANDOFF_PAGE) break;
    after = page[page.length - 1].attemptId;
  }
  report.expiryBacklog = await overdueCount();
  if (report.budgetExhausted) return finish(report);

  // R4-8: without the token the cron owns nothing — every attempt goes to ops.
  if (!track17Configured()) {
    report.disabled = true;
    const owned = await ownedAttempts(IN_WINDOW, sql`t.submitted_at, t.id`, HANDOFF_PAGE, link);
    await each(owned, async (a) => {
      const alert = toConfirmAlert(a, "17track is not configured in this environment, so it was not checked automatically");
      if (await handOffAttempt(mint(a.orderId), a.attemptId, "disabled", alert, false)) report.handedOff.push(a.attemptId);
    });
    return finish(report);
  }

  // 2. Registration of what the submit could not register (a crash, a 429).
  let requests = 0;
  const unregistered = await ownedAttempts(sql`t.registered_at IS NULL AND ${IN_WINDOW}`, sql`t.submitted_at, t.id`, TRACK17_BATCH, link);
  if (unregistered.length > 0) {
    if (budget.exhausted()) {
      report.budgetExhausted = true;
      return finish(report);
    }
    report.registration = await registerAttempts(unregistered, mint, budget);
    requests++;
  }

  // 3. Lookup.
  const due = await ownedAttempts(sql`t.registered_at IS NOT NULL AND ${IN_WINDOW}`, sql`t.last_check_at ASC NULLS FIRST, t.submitted_at, t.id`, TRACK17_BATCH, link);
  const asked: Array<{ attempt: OwnedAttempt; request: Track17Number }> = [];
  await each(due, async (a) => {
    const request = requestFor(a);
    if (request) asked.push({ attempt: a, request });
    else if (await handOffAttempt(mint(a.orderId), a.attemptId, "no-proven-key", toConfirmAlert(a, "its carrier option has no proven 17track key"))) {
      report.handedOff.push(a.attemptId);
    }
  });
  if (asked.length === 0) return finish(report);
  if (budget.exhausted()) {
    report.budgetExhausted = true;
    return finish(report);
  }
  if (requests > 0) await sleep(REQUEST_SPACING_MS);
  const answer = await track17TrackInfo(asked.map((a) => a.request), budget.call("17track gettrackinfo"));
  if (answer.kind === "rate-limited") {
    report.rateLimited = true;
    return finish(report);
  }
  if (answer.kind === "disabled") return finish(report);
  if (answer.kind === "failed") {
    report.lookupFailed = answer.failure;
    await each(asked.map((a) => a.attempt), async (a) => {
      await stampAttemptCheck(mint(a.orderId), a.attemptId, `lookup-failed:${answer.failure}`);
    });
    return finish(report);
  }
  const results = new Map(asked.map((a, i) => [a.attempt.attemptId, answer.results[i]]));
  await each(asked.map((a) => a.attempt), async (a) => {
    const { verdict, item } = results.get(a.attemptId)!;
    const job = mint(a.orderId);
    if (verdict === "verified") {
      const out = await confirmTrackingAttempt(job, a.attemptId, "carrier:track17", {
        evidence: item,
        inUse: inUseAlert(a),
        expired: unverifiedAlert(a),
      });
      if (out.kind === "refused") {
        // R4-10: the deadline passed while 17track was being asked — ops', never verified.
        (out.reason === "tracking-in-use" ? report.inUse : out.reason === "expired" ? report.expired : report.notPending).push(a.attemptId);
        return;
      }
      report.verified.push(a.attemptId);
      // Committed: the approval is dispatched by its executor and the SELF
      // run woken. Either may fail here; lifecycle recovery starts both.
      try {
        await startEffectDispatch(job, out.approveEffectId);
        await wakeLifecycle(job, out.submissionId, a.attemptId);
      } catch (error) {
        console.error(`[tracking-verify] attempt ${a.attemptId}: dispatch after commit failed; recovery owns it`, error);
      }
    } else if (verdict === "unknown") {
      // The cron never rejects: the customer may have posted the parcel.
      const alert = toConfirmAlert(a, "17track says the carrier has no such number (NotFound_InvalidCode)");
      if (await handOffAttempt(job, a.attemptId, "unknown", alert)) report.unknown.push(a.attemptId);
    } else if (await stampAttemptCheck(job, a.attemptId, "unreadable")) {
      report.unreadable.push(a.attemptId);
    }
  });
  return finish(report);
}

/** The attempts past their deadline the cron still owns. */
async function overdueCount(): Promise<number> {
  const [row] = rowsOf(
    await readQuery(sql`SELECT count(*)::int AS n FROM tracking_attempts t WHERE t.auto_check AND t.state = 'submitted' AND ${OVERDUE}`)
  );
  return Number(row?.n ?? 0);
}

/** A failure, or an expiry backlog, is never silent: one alert per hour (lifecycle recovery's convention). */
async function finish(report: Track17CheckReport): Promise<Track17CheckReport> {
  const hour = new Date().toISOString().slice(0, 13);
  if (report.expiryBacklog > 0) {
    await enqueueOpsAlert({
      dedupeKey: `tracking-verify-backlog:${hour}`,
      subject: `[returns] 17TRACK CHECK BEHIND — ${report.expiryBacklog} attempt(s) past their deadline`,
      body: [
        `The 17track check could not hand every self-booked tracking attempt past`,
        `its ${AUTO_CHECK_WINDOW} deadline to ops in one run (its time budget ran out, or a`,
        `handoff failed). None of them can be verified automatically any more; the`,
        `next run, in at most 2 hours, hands them on.`,
        ``,
        `Still waiting: ${report.expiryBacklog}`,
      ].join("\n"),
    });
  }
  if (report.errors.length > 0) {
    await enqueueOpsAlert({
      dedupeKey: `tracking-verify-failed:${hour}`,
      subject: `[returns] 17TRACK CHECK FAILED — ${report.errors.length} attempt(s)`,
      body: [
        `The 17track check could not process some self-booked tracking attempts.`,
        `It runs every 2 hours; an attempt it cannot verify reaches ops at its 72 h deadline.`,
        ``,
        ...report.errors.map((e) => `  ${e.attempt}: ${e.error}`),
      ].join("\n"),
    });
  }
  return report;
}
