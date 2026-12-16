import "server-only";
// What settles a proposal that went to Stripe (F4-1 T9.2, plan rev 2 R1-1).
//
// A proposal awaiting payment HOLDS its lines (drizzle/0017's one-holder
// index), and only Stripe's own answer about its checkout session may release
// them: age never proves that nobody paid. One function reads that answer and
// acts on it, for every path that wants a stale proposal out of the way — a
// newer proposal for the same order, the abandonment job, and (through
// `applyCheckoutPayment`, the webhook's own acceptance path) the webhook:
//
//   open      → expire it at Stripe, then READ AGAIN (never assume the result)
//   expired   → abandon the submission by compare-and-set on (submission,
//               session): the cascade releases its lines
//   complete  → accept it exactly as the webhook would — a late webhook then
//               finds a `duplicate`; the lines stay held throughout
//
// Anything else (no status, a different session) releases nothing.
import { sql } from "drizzle-orm";
import type Stripe from "stripe";
import { readQuery, writeDb } from "@/db/drizzle";
import type { PaidOutcome } from "@/db/submissions";
import type { Agreement } from "@/lib/agreement";
import type { SubmissionLineInput } from "@/db/submissions";
import { describeError, describeErrorWithStack } from "@/lib/describeError";
import { startLifecycle } from "@/lib/lifecycle/run";
import { stripeClient } from "@/lib/stripe";
import { awaitingPayment, awaitsLifecycle } from "@/lib/submissionStates";
import type { VerifiedOrderId, VerifiedSubmission } from "./identity";
import { enqueueOpsAlert } from "./opsAlertOutbox";
import { acceptPaidSubmission, proposeSubmission, resolveCommand, submissionOf } from "./submissionScope";
import type { SubmitCommand } from "@/lib/submitCommand";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** A proposal is old enough to settle once its Stripe session cannot still be open (24 h, plus margin). */
export const STALE_PROPOSAL_AGE = "25 hours";

/**
 * Start (or find) the submission's lifecycle run. A failure is logged only:
 * intent is recorded, so lifecycle recovery (B7) starts the run.
 */
async function startRun(orderId: VerifiedOrderId, submissionId: string, generation: number) {
  try {
    await startLifecycle(orderId, submissionId, generation);
  } catch (error) {
    console.error(
      `Checkout payment: lifecycle not started for submission ${submissionId} (recovery owns it):`,
      describeErrorWithStack(error)
    );
  }
}

/**
 * The customer paid, and we deliberately confirmed nothing: the payment is not
 * the one the submission asked for. Either it paid an OLD checkout the
 * customer had already replaced (another tab), or its amount, currency,
 * status or session do not match what was agreed. Confirming it would create
 * a return for terms nobody paid for, so a human decides: refund it in
 * Stripe, or honour it. Nothing here moves money.
 *
 * Through the outbox, keyed on the session: a redelivered webhook is one alert.
 */
async function alertPaymentNotConfirmed(
  orderId: string,
  session: Stripe.Checkout.Session,
  paymentIntentId: string | null,
  outcome: Exclude<PaidOutcome, { kind: "accepted" } | { kind: "duplicate" }>
) {
  const why =
    outcome.kind === "superseded"
      ? `it pays a checkout the customer had already replaced (submission ${outcome.state})`
      : outcome.kind === "mismatch"
        ? `it does not match the agreed terms: ${outcome.detail}`
        : `its submission does not exist`;
  await enqueueOpsAlert({
    dedupeKey: `paid-unconfirmed:${session.id}`,
    subject: `[returns] PAID, NOT CONFIRMED — order ${orderId}`,
    body: [
      `Stripe took a payment for order ${orderId} and NO return was created, because ${why}.`,
      ``,
      `Session:        ${session.id}`,
      `Payment intent: ${paymentIntentId ?? "(none)"}`,
      `Amount:         ${((session.amount_total ?? 0) / 100).toFixed(2)} ${String(session.currency ?? "").toUpperCase()}`,
      ``,
      `Nothing was refunded automatically. Check the order's current submission`,
      `(return_submissions), then either refund this payment in Stripe or`,
      `honour it by hand — do not do both.`,
    ].join("\n"),
  });
}

/** The session's PaymentIntent id, whichever shape Stripe sent it in. */
export const paymentIntentOf = (session: Stripe.Checkout.Session): string | null =>
  typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;

/**
 * A completed checkout session's payment, applied to its submission — the ONE
 * acceptance path (the Stripe webhook, the abandonment job and a newer
 * proposal all come here): accept only the payment the submission asked for
 * (this session, this amount, EUR, paid), store the PaymentIntent, start the
 * lifecycle run; a redelivery is a `duplicate` that (re)starts a run a crash
 * never started; anything else is put in front of a human.
 *
 * `submission` is the order's own (a submission the order does not own is
 * reported exactly like one that does not exist).
 */
export async function applyCheckoutPayment(
  orderId: VerifiedOrderId,
  submission: VerifiedSubmission | null,
  session: Stripe.Checkout.Session
): Promise<PaidOutcome> {
  if (submission && submission.orderId !== orderId) {
    throw new Error(`applyCheckoutPayment: submission ${submission.id} is not order ${orderId}'s`);
  }
  const paymentIntentId = paymentIntentOf(session);
  const outcome: PaidOutcome = submission
    ? await acceptPaidSubmission(submission, {
        sessionId: session.id,
        amountTotal: session.amount_total ?? null,
        currency: session.currency ?? null,
        paymentStatus: session.payment_status ?? null,
        paymentIntent: paymentIntentId,
      })
    : { kind: "unknown-submission" };

  // A redelivery of a payment already taken: nothing is accepted twice. A
  // submission still in `processing` may be one whose first delivery died
  // between intent and starting its run, so the redelivery starts it —
  // idempotent per generation (lib/lifecycle/run.ts).
  if (outcome.kind === "duplicate") {
    if (submission && awaitsLifecycle(outcome.state)) await startRun(orderId, submission.id, outcome.generation);
    return outcome;
  }
  if (outcome.kind !== "accepted" || !submission) {
    await alertPaymentNotConfirmed(
      orderId,
      session,
      paymentIntentId,
      outcome.kind === "accepted" ? { kind: "unknown-submission" } : outcome
    );
    return outcome;
  }

  // Q1: the payment is owned by the acceptance itself — the same statement
  // upserted `order_payments` and set `payment_id` (submissionScope.ts
  // recordIntent). Nothing is written to the order row.

  // Intent is recorded (processing + shipment + the agreed lane's planned
  // effects, one statement). The lifecycle run does the rest.
  await startRun(orderId, submission.id, outcome.generation);
  return outcome;
}

/** What Stripe's evidence did to a proposal. */
export type CheckoutSettlement =
  /** Stripe says the session expired: the submission was abandoned (this call or an earlier one) and its lines released. */
  | { kind: "released" }
  /** Stripe says the session is complete: it was accepted through the webhook's path; its lines stay held. */
  | { kind: "paid"; outcome: PaidOutcome }
  /** Nothing proves it can no longer be paid, or the compare-and-set wrote nothing: it keeps its lines. */
  | { kind: "unsettled"; detail: string };

/** The caller's time budget ran out before a Stripe call could be made. */
export class StripeBudgetExhausted extends Error {
  constructor(deadline: number) {
    super(`the Stripe budget ended at ${new Date(deadline).toISOString()}`);
    this.name = "StripeBudgetExhausted";
  }
}

/**
 * The request options that hold ONE Stripe call to what is left of `deadline`
 * (Codex T9 review #2): the remaining time is the call's own `timeout`
 * (stripe-node per-request option; its default is 80 s), and the client's
 * automatic network retries are off for it — each retry would get a fresh
 * timeout and run past the deadline. A call that cannot be given at least
 * 1 ms is not made. Without a deadline the client's defaults apply.
 */
export function withinBudget(deadline: number | undefined): Stripe.RequestOptions | undefined {
  if (deadline === undefined) return undefined;
  const remaining = Math.floor(deadline - Date.now());
  // stripe-node ignores a timeout of 0 (it falls back to the default), so the floor is 1 ms.
  if (remaining < 1) throw new StripeBudgetExhausted(deadline);
  return { timeout: remaining, maxNetworkRetries: 0 };
}

/**
 * Stripe's half of settling a session, shared by `settleCheckoutSession` and
 * `proposeAgreement` (F5c): read it; if still open, expire it and read it
 * AGAIN — the second read decides (the customer may have paid a moment
 * before the expiry arrived), never the expiry's error. Writes nothing.
 */
async function expireAndRead(
  sessionId: string,
  options: { deadline?: number } = {}
): Promise<{ session: Stripe.Checkout.Session; expireFailed: string | null }> {
  const sessions = stripeClient().checkout.sessions;
  let session = await sessions.retrieve(sessionId, undefined, withinBudget(options.deadline));
  let expireFailed: string | null = null;
  if (session.status === "open") {
    try {
      await sessions.expire(sessionId, undefined, withinBudget(options.deadline));
    } catch (error) {
      expireFailed = describeError(error);
    }
    session = await sessions.retrieve(sessionId, undefined, withinBudget(options.deadline));
  }
  return { session, expireFailed };
}

/**
 * Settle the proposal `sub`, whose checkout session is `sessionId`, on
 * Stripe's evidence (above). `job` is the caller's credential for the order.
 * With `deadline` (epoch ms), every Stripe call is bounded by the time left
 * (`withinBudget`); one that times out or cannot start THROWS, and nothing
 * is written for this proposal.
 */
export async function settleCheckoutSession(
  job: VerifiedOrderId,
  sub: VerifiedSubmission,
  sessionId: string,
  options: { deadline?: number } = {}
): Promise<CheckoutSettlement> {
  if (sub.orderId !== job) throw new Error(`settleCheckoutSession: submission ${sub.id} is not order ${job}'s`);
  const { session, expireFailed } = await expireAndRead(sessionId, options);
  if (session.id !== sessionId) return { kind: "unsettled", detail: `Stripe answered session ${session.id} for ${sessionId}` };

  switch (session.status) {
    case "complete":
      return { kind: "paid", outcome: await applyCheckoutPayment(job, sub, session) };
    case "expired": {
      const written = rowsOf(
        await writeDb(sub).execute(sql`
          UPDATE return_submissions SET state = 'abandoned'
           WHERE id = ${sub.id} AND order_id = ${sub.orderId}
             AND ${awaitingPayment(sql`return_submissions`)}
             AND stripe_session_id = ${sessionId}
          RETURNING id`)
      );
      return written.length === 1
        ? { kind: "released" }
        : { kind: "unsettled", detail: `submission ${sub.id} is no longer awaiting payment on session ${sessionId}` };
    }
    default:
      return {
        kind: "unsettled",
        detail: `Stripe says session ${sessionId} is ${session.status ?? "(no status)"}${expireFailed ? `; expire failed: ${expireFailed}` : ""}`,
      };
  }
}

/**
 * Save a new agreement for the order — F5c, paid wins (round-2 decision):
 *
 *   1. `resolveCommand` (locked read): a replay is answered
 *      `submission-in-progress` (the submit handler answers it from what the
 *      command stored); otherwise the order's live proposal, if any, and its
 *      session id.
 *   2. That session is expired at Stripe and read again (`expireAndRead`).
 *      Complete → the earlier proposal is ACCEPTED through the webhook's own
 *      path (`applyCheckoutPayment`, the acceptance `settleCheckoutSession`
 *      runs) and the new submit is refused `previous-return-paid`: a
 *      customer's completed payment is never turned into a refund by hand.
 *      Anything but expired → `submission-in-progress`, nothing written.
 *   3. `proposeSubmission` (locked write) supersedes that proposal only if
 *      this command still has no submission AND its session is the one
 *      Stripe answered for; otherwise replay / conflict.
 *
 * A stale duplicate finds its own command in (1) or (3) and never touches a
 * newer proposal; it can at most ask Stripe about a proposal that was
 * already replaced (whose session the replacing call already expired).
 */
export async function proposeAgreement(
  orderId: VerifiedOrderId,
  input: { returnMethod: string; agreement: Agreement; lines: readonly SubmissionLineInput[]; command: SubmitCommand }
): Promise<{ ok: true; submission: VerifiedSubmission } | { ok: false; reason: "submission-in-progress" | "previous-return-paid" }> {
  const resolved = await resolveCommand(orderId, input.command.id);
  if (resolved.kind === "replay") return { ok: false, reason: "submission-in-progress" };
  const prior = resolved.prior;
  if (prior?.stripeSessionId) {
    const { session } = await expireAndRead(prior.stripeSessionId);
    if (session.id !== prior.stripeSessionId) return { ok: false, reason: "submission-in-progress" };
    if (session.status === "complete") {
      await applyCheckoutPayment(orderId, prior.submission, session);
      return { ok: false, reason: "previous-return-paid" };
    }
    if (session.status !== "expired") return { ok: false, reason: "submission-in-progress" };
  }
  const proposed = await proposeSubmission(orderId, {
    ...input,
    prior: prior ? { id: prior.submission.id, stripeSessionId: prior.stripeSessionId } : null,
  });
  return proposed.ok ? proposed : { ok: false, reason: "submission-in-progress" };
}

export type StaleProposalReport = {
  released: string[];
  paid: string[];
  unsettled: Array<{ submission: string; detail: string }>;
  failed: Array<{ submission: string; error: string }>;
  budgetExhausted: boolean;
};

/**
 * The abandonment job (amphora-sync): proposals awaiting payment for longer
 * than a Stripe session can stay open are SETTLED, never abandoned on age —
 * age only selects them. One that never had a session never had a payable URL
 * (the URL is handed out only after its session attached, and a failed attach
 * expires its session): it is abandoned by compare-and-set on "still no
 * session". One with a session goes through `settleCheckoutSession`.
 *
 * `mint` is the cron route's credential for one order: identity is minted
 * only at the allowed entry points (F1 boundary), never in lib/.
 *
 * `deadline` bounds the whole sweep, Stripe calls included (Codex T9 review
 * #2): it is checked before each candidate and passed into every Stripe call
 * as its timeout, so a stalled Stripe cannot hold amphora-sync past it. The
 * sweep then stops with `budgetExhausted`; the rest waits for the next run.
 */
export async function settleStaleProposals(
  mint: (orderId: string) => VerifiedOrderId,
  options: { deadline: number; limit?: number }
): Promise<StaleProposalReport> {
  const report: StaleProposalReport = { released: [], paid: [], unsettled: [], failed: [], budgetExhausted: false };
  const candidates = rowsOf(
    await readQuery(sql`
      SELECT s.id, s.order_id, s.stripe_session_id FROM return_submissions s
       WHERE ${awaitingPayment(sql`s`)} AND s.created_at < now() - ${STALE_PROPOSAL_AGE}::interval
       ORDER BY s.created_at, s.id
       LIMIT ${options.limit ?? 20}`)
  );
  for (const row of candidates) {
    if (Date.now() >= options.deadline) {
      report.budgetExhausted = true;
      break;
    }
    const submissionId = String(row.id);
    try {
      const job = mint(String(row.order_id));
      const sub = await submissionOf(job, submissionId);
      if (!sub) continue;
      if (!row.stripe_session_id) {
        const written = rowsOf(
          await writeDb(sub).execute(sql`
            UPDATE return_submissions SET state = 'abandoned'
             WHERE id = ${sub.id} AND order_id = ${sub.orderId}
               AND ${awaitingPayment(sql`return_submissions`)} AND stripe_session_id IS NULL
            RETURNING id`)
        );
        if (written.length === 1) report.released.push(submissionId);
        else report.unsettled.push({ submission: submissionId, detail: "a session attached since it was read" });
        continue;
      }
      const settled = await settleCheckoutSession(job, sub, String(row.stripe_session_id), { deadline: options.deadline });
      if (settled.kind === "released") report.released.push(submissionId);
      else if (settled.kind === "paid") report.paid.push(submissionId);
      else report.unsettled.push({ submission: submissionId, detail: settled.detail });
    } catch (error) {
      // The budget ended before a Stripe call could start: this proposal was
      // not tried, and neither is any after it.
      if (error instanceof StripeBudgetExhausted) {
        report.budgetExhausted = true;
        break;
      }
      report.failed.push({ submission: submissionId, error: describeError(error) });
      // A call held to the remaining budget that timed out ended at the deadline.
      if (Date.now() >= options.deadline) {
        report.budgetExhausted = true;
        break;
      }
    }
  }
  return report;
}
