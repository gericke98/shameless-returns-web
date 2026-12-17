import "server-only";
// Change-method R2-3 + R3-6 + R3-8 item 4/5: the pay link of a fee rise, and
// the ONE function that applies its payment.
//
// Pay link. The change row exists (`awaiting_payment`) before any Stripe
// session: the session is created with idempotency key
// `method-change:<id>` and attached by compare-and-set (`stripe_session_id
// IS NULL`), so a lost response is always findable and a repeat creates
// nothing new. Its metadata names the change (`method_change_id`) and the
// order (`id`, the webhook's credential) — never a submission, so the
// submission checkout path can never take it. The pay-link email effect
// waits for the URL (its prerequisite) and is started after the attach.
//
// Payment application (R3-6). The webhook and the reconcile both call
// `applyMethodChangePayment`. Under the lifecycle locks and then the change
// row's own lock, ONE statement decides only the FIRST application: it binds
// the payment ALWAYS (`order_payments` + `submission_payments` role
// method_change, R3-1), re-checks C2 (eligibility.ts, `self` excluded, the
// pickup still ≥ 3 days) and either commits (C4's statements follow in the
// same transaction) or marks the change `refused_after_payment` with the
// payment's refund obligation (drizzle/0024, `method-change:<id>`) and the
// `method-change-refunded:<id>` alert. A second application finds the
// payment applied and answers the stored disposition: no re-check, no refund.
//
// Reconcile (amphora-sync): every change awaiting payment with a session is
// READ at Stripe — complete → the same application; expired → `expired`, its
// unsent pay-link email superseded, one alert; open → nothing. No session yet
// → the attach is made again. Local age never decides anything.
//
// NOT "use server".
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type Stripe from "stripe";
import { readQuery, writeDb } from "@/db/drizzle";
import { getOrderByIdFresh } from "@/db/queries";
import { describeError } from "@/lib/describeError";
import { dictionaries } from "@/lib/i18n";
import { submissionEmailLocale } from "@/lib/emailLanguage";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { dispatchPaymentRefunds, refundObligationsStatement, stripeRefundSender } from "@/lib/payments/refundLedger";
import { StripeBudgetExhausted, paymentIntentOf, withinBudget } from "@/lib/server/checkoutSettlement";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { appEnv } from "@/lib/server/serviceEnv";
import { classifyStripeError, type StripeErrorClass } from "@/lib/server/stripeErrors";
import { stripeClient } from "@/lib/stripe";
import { afterDecision } from "./afterCommit";
import { commitStatements } from "./commit";
import { refusalQuery } from "./eligibility";
import { payLinkKey } from "./keys";
import { changeAwaitingPayment, changeFailed, changeUnknown, isChangeAwaitingPayment, isChangeUnknown } from "./states";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** A Checkout session lives at most 24 h (Stripe's maximum); the pickup lead time allows for it (R2-3). */
export const PAY_LINK_LIFETIME_SECONDS = 24 * 60 * 60;

export const payLinkIdempotencyKey = (changeId: string) => `method-change:${changeId}`;

/**
 * K7 (Codex 283822e): the complete create request, persisted with its FIRST
 * use of the key and sent unchanged on every retry (Stripe replays a key's
 * saved result only for the same parameters). Its expiry is computed then —
 * now + 24 h — never from the change's `created_at`. Null when the change is
 * no longer awaiting payment.
 */
async function creationIntent(job: VerifiedOrderId, change: any): Promise<any | null> {
  if (change.checkout_intent) return change.checkout_intent;
  const order = await getOrderByIdFresh(String(change.order_id));
  if (!order) throw new Error(`pay link: order ${change.order_id} is gone`);
  // D11-A (drizzle/0030): the changed submission's own language, decided with
  // its agreement — frozen into the intent below with every other parameter.
  const locale = await submissionEmailLocale(String(change.order_id), String(change.submission_id));
  if (!locale) throw new Error(`pay link: submission ${change.submission_id} is not order ${change.order_id}'s`);
  const t = dictionaries[locale];
  const params = {
    mode: "payment",
    payment_method_types: ["card"],
    customer_email: order.email,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "EUR",
          product_data: { name: t.summary.returnShipping, description: "Shameless Collective" },
          unit_amount: Number(change.amount_cents),
        },
      },
    ],
    client_reference_id: String(change.id),
    metadata: { id: String(change.order_id), method_change_id: String(change.id) },
    expires_at: Math.floor(Date.now() / 1000) + PAY_LINK_LIFETIME_SECONDS,
    success_url: `${appEnv().publicUrl}/success?submission=${change.submission_id}`,
    cancel_url: `${appEnv().publicUrl}/`,
  };
  await writeDb(job).execute(sql`
    UPDATE method_changes mc SET checkout_intent = ${JSON.stringify(params)}::jsonb, checkout_requested_at = now(), updated_at = now()
     WHERE mc.id = ${change.id}::uuid AND ${changeAwaitingPayment(sql`mc`)} AND mc.checkout_intent IS NULL`);
  // Ours, or a concurrent attempt's: the stored one is THE intent.
  const [row] = rowsOf(
    await readQuery(sql`SELECT checkout_intent FROM method_changes mc WHERE mc.id = ${change.id}::uuid AND ${changeAwaitingPayment(sql`mc`)}`)
  );
  return row?.checkout_intent ?? null;
}

export type PayLinkAttach = { attached: boolean; url: string | null; outcome?: StripeErrorClass["kind"] };

/** Create (or find, by idempotency key) the change's session from its persisted intent, and attach it by compare-and-set. */
export async function attachPayLink(
  job: VerifiedOrderId,
  change: any,
  /** R1-A10: the caller's deadline (the reconcile's Stripe share); none for the customer's own request. */
  options: { deadline?: number } = {}
): Promise<PayLinkAttach> {
  if (!isChangeAwaitingPayment(String(change.state))) return { attached: false, url: null };
  if (change.stripe_session_id) return { attached: true, url: change.pay_url ?? null };
  // Spent before anything is recorded: no attempt, nothing sent (the caller reports its budget).
  withinBudget(options.deadline);
  const intent = await creationIntent(job, change);
  if (!intent) return { attached: false, url: null };
  // cm-plan Q3: the attempt is recorded BEFORE Stripe is called, in its own
  // committed statement. One still recorded from an earlier run had no
  // outcome (the process died after Stripe may have executed it): it is
  // folded into checkout_ambiguous_at — absence of a caught error never
  // proves that nothing was created.
  const attempt = await beginAttempt(job, String(change.id));
  if (!attempt) return { attached: false, url: null };
  if (attempt.pastKey && attempt.ambiguous) {
    // An earlier attempt may have created a session and Stripe no longer
    // keeps the key: a retry could only be refused on the stale intent, or
    // create a second session. Not sent; an operator resolves it.
    const outcome: StripeErrorClass = { kind: "ambiguous", reason: "an earlier creation attempt has no recorded outcome, and the idempotency key is past 24 h" };
    await recordCreationFailure(job, change, outcome, attempt.id);
    return { attached: false, url: null, outcome: outcome.kind };
  }
  let client: Stripe;
  try {
    client = stripeClient();
  } catch (error) {
    // No request was built, let alone sent; missing keys do not heal by themselves.
    await recordCreationFailure(job, change, { kind: "blocked", reason: describeError(error) }, attempt.id);
    return { attached: false, url: null, outcome: "blocked" };
  }
  // R1-A10: the call is held to what is left of the caller's deadline. Spent
  // since the attempt was recorded: the request is never built, so this
  // attempt's outcome is `not-sent` (the change keeps awaiting payment).
  let held: Stripe.RequestOptions | undefined;
  try {
    held = withinBudget(options.deadline);
  } catch (error) {
    if (!(error instanceof StripeBudgetExhausted)) throw error;
    await recordCreationFailure(job, change, { kind: "not-sent", reason: describeError(error) }, attempt.id);
    throw error;
  }
  let session: Stripe.Checkout.Session;
  try {
    session = await client.checkout.sessions.create(intent, { ...held, idempotencyKey: payLinkIdempotencyKey(String(change.id)) });
  } catch (error) {
    const outcome = classifyStripeError(error);
    await recordCreationFailure(job, change, outcome, attempt.id);
    return { attached: false, url: null, outcome: outcome.kind };
  }
  return attachSession(job, String(change.id), session);
}

/**
 * cm-plan Q3: record this creation attempt (its own id and time) before the
 * call — one committed statement on a change awaiting payment with no
 * session and a persisted intent. An attempt still recorded is one whose
 * outcome was never written: from here on it is "may have created a
 * session" (checkout_ambiguous_at, from its own time). Answers whether any
 * earlier attempt may have created one and whether the key's 24 h are over.
 */
async function beginAttempt(job: VerifiedOrderId, changeId: string): Promise<{ id: string; ambiguous: boolean; pastKey: boolean } | null> {
  const id = randomUUID();
  const [row] = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE method_changes mc
         SET checkout_ambiguous_at = CASE WHEN mc.checkout_attempt IS NOT NULL
                                          THEN COALESCE(mc.checkout_ambiguous_at, mc.checkout_attempted_at)
                                          ELSE mc.checkout_ambiguous_at END,
             checkout_attempt = ${id}::uuid, checkout_attempted_at = clock_timestamp(), updated_at = now()
       WHERE mc.id = ${changeId}::uuid AND ${changeAwaitingPayment(sql`mc`)} AND mc.stripe_session_id IS NULL
         AND mc.checkout_intent IS NOT NULL
      RETURNING mc.checkout_ambiguous_at IS NOT NULL AS ambiguous,
                now() >= mc.checkout_requested_at + interval '24 hours' AS past_key`)
  );
  return row ? { id, ambiguous: row.ambiguous === true, pastKey: row.past_key === true } : null;
}

/** The session, attached by compare-and-set to a change awaiting payment with none; its email started. */
async function attachSession(job: VerifiedOrderId, changeId: string, session: Stripe.Checkout.Session): Promise<PayLinkAttach> {
  const expiresAt = session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null;
  const [row] = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE method_changes mc
         SET stripe_session_id = ${session.id}, pay_url = ${session.url ?? null}, session_expires_at = ${expiresAt}::timestamptz,
             checkout_last_error = NULL, checkout_attempt = NULL, checkout_attempted_at = NULL, updated_at = now()
       WHERE mc.id = ${changeId}::uuid AND ${changeAwaitingPayment(sql`mc`)} AND mc.stripe_session_id IS NULL
      RETURNING mc.id`)
  );
  if (!row) return { attached: false, url: null };
  await startPayLinkEmail(job, changeId);
  return { attached: true, url: session.url ?? null };
}

/**
 * K7: what a failed create means for the change, decided in ONE statement
 * from the persisted creation facts (never from the change's age):
 *   not-sent   nothing happened; the next reconcile retries the same intent.
 *   blocked    nothing happened and it will not heal: one alert, retried.
 *   ambiguous  a session may exist: within the key's 24 h the same intent
 *              is retried (Stripe replays it); past them → `unknown` + alert
 *              (an operator resolves it: resolve-method-change). cm-plan Q3:
 *              an attempt recorded with no outcome (the run died) is ambiguous
 *              too (beginAttempt folds it in), and past the key's 24 h such a
 *              change goes `unknown` without calling Stripe again.
 *   rejected   Stripe's definitive "no" to this request. Definitive for the
 *              change when no earlier attempt may have created a session, or
 *              while the key still holds the earlier result → `failed`
 *              (`pay-link-not-created`), the slot released, its email
 *              superseded, one alert. Otherwise → `unknown` + alert.
 * Each outcome is THIS attempt's (`attemptId`, recorded before the call) and
 * closes it; a superseded attempt's late outcome matches nothing.
 */
async function recordCreationFailure(job: VerifiedOrderId, change: any, outcome: StripeErrorClass, attemptId: string) {
  const changeId = String(change.id);
  const lines = (title: string, tail: string[]) => [
    title,
    ``,
    `Order:       ${change.order_id}`,
    `Submission:  ${change.submission_id}`,
    `Change:      ${changeId}`,
    `Stripe:      ${outcome.reason}`,
    ``,
    ...tail,
  ].join("\n");
  const failedAlert = {
    dedupeKey: `method-change-failed:${changeId}`,
    subject: `[returns] METHOD CHANGE FAILED — pay link not created, order ${change.order_id}`,
    body: lines(`Stripe definitively refused to create the pay link of a method change (SELF → Amphora collection).`, [
      `Nothing was changed: the return is still self-shipped and nothing was charged. A NEW change`,
      `request may be made.`,
    ]),
  };
  const unknownAlert = {
    dedupeKey: `method-change-unknown:${changeId}`,
    subject: `[returns] METHOD CHANGE PAY LINK UNKNOWN — order ${change.order_id}`,
    body: lines(`A method change's pay link may have been created at Stripe, and Stripe can no longer say (its idempotency key is past 24 h).`, [
      `Look in Stripe for a Checkout session with metadata method_change_id = ${changeId}, then:`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-method-change.ts --change ${changeId} --session <cs_…> --by <you> --evidence "<what you saw>" --write`,
      `or, if none exists:`,
      `  npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-method-change.ts --change ${changeId} --not-created --by <you> --evidence "<what you saw>" --write`,
    ]),
  };
  const blockedAlert = {
    dedupeKey: `method-change-pay-link-blocked:${changeId}`,
    subject: `[returns] METHOD CHANGE PAY LINK BLOCKED — Stripe configuration, order ${change.order_id}`,
    body: lines(`Stripe refused to create a method change's pay link before doing anything, for a reason that will not heal by itself (key or permission).`, [
      `Fix the Stripe configuration; the next amphora-sync reconcile creates it.`,
    ]),
  };
  const kind = outcome.kind;
  const pastKey = sql`now() >= mc.checkout_requested_at + interval '24 hours'`;
  const [row] = rowsOf(
    await writeDb(job).execute(sql`
      WITH mc AS (
        SELECT * FROM method_changes x
         WHERE x.id = ${changeId}::uuid AND ${changeAwaitingPayment(sql`x`)} AND x.stripe_session_id IS NULL AND x.checkout_intent IS NOT NULL
           -- cm-plan Q3: the outcome of THIS attempt only; a later attempt's own outcome decides that one.
           AND x.checkout_attempt = ${attemptId}::uuid
      ),
      d AS (
        SELECT CASE
          WHEN ${kind} = 'ambiguous' AND ${pastKey} THEN 'unknown'
          WHEN ${kind} = 'rejected' AND (mc.checkout_ambiguous_at IS NULL OR NOT ${pastKey}) THEN 'failed'
          WHEN ${kind} = 'rejected' THEN 'unknown'
          ELSE 'awaiting_payment' END AS next
          FROM mc
      ),
      up AS (
        UPDATE method_changes x
           SET state = d.next,
               failure = CASE WHEN d.next = 'failed' THEN 'pay-link-not-created' END,
               checkout_ambiguous_at = CASE WHEN ${kind} = 'ambiguous' THEN COALESCE(x.checkout_ambiguous_at, x.checkout_attempted_at) ELSE x.checkout_ambiguous_at END,
               checkout_attempt = NULL, checkout_attempted_at = NULL,
               checkout_last_error = ${`${kind}: ${outcome.reason}`}, updated_at = now()
          FROM d
         WHERE x.id = ${changeId}::uuid AND ${changeAwaitingPayment(sql`x`)} AND x.stripe_session_id IS NULL
           AND x.checkout_attempt = ${attemptId}::uuid
        RETURNING x.state
      ),
      sup AS (
        UPDATE shipment_effects e SET state = 'superseded', outcome_at = now(), last_error = 'pay link not created'
         WHERE e.method_change_id = ${changeId}::uuid AND e.kind = 'notify' AND e.command_key = ${payLinkKey(changeId)}
           AND e.state = 'undispatched' AND EXISTS (SELECT 1 FROM up WHERE ${changeFailed(sql`up`)})
        RETURNING e.id
      ),
      a1 AS (${opsAlertStatement(failedAlert, sql`EXISTS (SELECT 1 FROM up WHERE ${changeFailed(sql`up`)})`)}),
      a2 AS (${opsAlertStatement(unknownAlert, sql`EXISTS (SELECT 1 FROM up WHERE ${changeUnknown(sql`up`)})`)}),
      a3 AS (${opsAlertStatement(blockedAlert, sql`${kind} = 'blocked' AND EXISTS (SELECT 1 FROM up)`)})
      SELECT (SELECT state FROM up) AS state`)
  );
  const next = row?.state ?? null;
  if (next === "failed") noteQueued(failedAlert);
  if (next === "unknown") noteQueued(unknownAlert);
  if (kind === "blocked" && next) noteQueued(blockedAlert);
  console.error(`[method-change] ${changeId}: pay link not created (${kind}) → ${next ?? "unchanged"}: ${outcome.reason}`);
}

/**
 * K7: an operator's resolution of an `unknown` pay link, with who and what
 * was seen. `session`: the Checkout session found in Stripe — read back, it
 * must be THIS change's (metadata + client_reference_id, EUR, the amount),
 * then attached by the same compare-and-set (the change waits for payment
 * again; the reconcile applies a paid one). `not-created`: none exists →
 * `failed` (`pay-link-not-created`), the slot released.
 */
export async function resolveMethodChange(
  mint: (orderId: string) => VerifiedOrderId,
  input: { changeId: string; verdict: { kind: "session"; sessionId: string } | { kind: "not-created" }; by: string; evidence: string },
  options: { write: boolean }
): Promise<string> {
  if (!input.by?.trim() || !input.evidence?.trim()) return "refused: --by and --evidence are required";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.changeId)) return "refused: --change must be a uuid";
  const [change] = rowsOf(await readQuery(sql`SELECT * FROM method_changes WHERE id = ${input.changeId}::uuid`));
  if (!change) return `refused: no change ${input.changeId}`;
  // The entry point's credential for the change's own order (F1 rule 4).
  const job = mint(String(change.order_id));
  if (!isChangeUnknown(String(change.state))) return `refused: change ${input.changeId} is ${change.state}, not unknown`;
  const resolution = { by: input.by, evidence: input.evidence, verdict: input.verdict, at: new Date().toISOString() };
  if (input.verdict.kind === "session") {
    const session = await stripeClient().checkout.sessions.retrieve(input.verdict.sessionId);
    const mismatch =
      session.metadata?.method_change_id !== input.changeId || session.client_reference_id !== input.changeId
        ? `session ${session.id} is not this change's`
        : String(session.currency ?? "").toLowerCase() !== "eur" || session.amount_total !== Number(change.amount_cents)
          ? `session ${session.id} is not ${change.amount_cents} EUR cents`
          : null;
    if (mismatch) return `refused: ${mismatch}`;
    if (!options.write) return `dry run: would attach ${session.id} (${session.status}, ${session.payment_status}) to ${input.changeId}`;
    const [row] = rowsOf(
      await writeDb(job).execute(sql`
        UPDATE method_changes mc SET state = 'awaiting_payment', resolution = ${JSON.stringify(resolution)}::jsonb, updated_at = now()
         WHERE mc.id = ${input.changeId}::uuid AND ${changeUnknown(sql`mc`)}
        RETURNING mc.id`)
    );
    if (!row) return `refused: change ${input.changeId} changed meanwhile`;
    const attached = await attachSession(job, input.changeId, session);
    return attached.attached ? `recorded: ${session.id} attached; the reconcile applies its payment` : `refused: the session could not be attached`;
  }
  if (!options.write) return `dry run: would record ${input.changeId} failed (pay-link-not-created)`;
  const [row] = rowsOf(
    await writeDb(job).execute(sql`
      WITH up AS (
        UPDATE method_changes mc SET state = 'failed', failure = 'pay-link-not-created', resolution = ${JSON.stringify(resolution)}::jsonb, updated_at = now()
         WHERE mc.id = ${input.changeId}::uuid AND ${changeUnknown(sql`mc`)}
        RETURNING mc.id
      ),
      sup AS (
        UPDATE shipment_effects e SET state = 'superseded', outcome_at = now(), last_error = 'pay link not created'
          FROM up WHERE e.method_change_id = up.id AND e.kind = 'notify' AND e.command_key = ${payLinkKey(input.changeId)} AND e.state = 'undispatched'
        RETURNING e.id
      )
      SELECT (SELECT count(*) FROM up)::int AS n`)
  );
  return Number(row?.n) === 1 ? `recorded: ${input.changeId} failed (pay-link-not-created)` : `refused: change ${input.changeId} changed meanwhile`;
}

async function startPayLinkEmail(job: VerifiedOrderId, changeId: string) {
  const [email] = rowsOf(
    await readQuery(sql`
      SELECT e.id FROM shipment_effects e
       WHERE e.method_change_id = ${changeId}::uuid AND e.kind = 'notify' AND e.command_key = ${payLinkKey(changeId)}
         AND e.state = 'undispatched'`)
  );
  if (email) await startEffectDispatch(job, String(email.id));
}

export type PaymentApplication =
  | { kind: "applied"; changeId: string; disposition: "committed" | "refused_after_payment"; paymentId: string }
  | { kind: "duplicate"; changeId: string; state: string }
  | { kind: "not-applicable"; changeId: string; detail: string };

/**
 * R3-6: apply the paid session `session` to change `changeId` of order `job`.
 * The first application decides; every later one answers what it decided.
 */
export async function applyMethodChangePayment(
  job: VerifiedOrderId,
  changeId: string,
  session: Stripe.Checkout.Session
): Promise<PaymentApplication> {
  const [change] = rowsOf(
    await readQuery(sql`SELECT * FROM method_changes WHERE id = ${changeId}::uuid AND order_id = ${job}`)
  );
  if (!change) return { kind: "not-applicable", changeId, detail: `change ${changeId} is not order ${job as string}'s` };
  if (change.payment_id) return { kind: "duplicate", changeId, state: String(change.state) };
  const intent = paymentIntentOf(session);
  const mismatch =
    change.stripe_session_id !== session.id
      ? `session ${session.id} is not the change's (${change.stripe_session_id ?? "none attached"})`
      : session.payment_status !== "paid"
        ? `session ${session.id} is ${session.payment_status}`
        : String(session.currency ?? "").toLowerCase() !== "eur"
          ? `session ${session.id} is in ${session.currency}`
          : session.amount_total !== Number(change.amount_cents)
            ? `session ${session.id} took ${session.amount_total}, the change asked ${change.amount_cents}`
            : !intent
              ? `session ${session.id} has no PaymentIntent`
              : null;
  if (mismatch) return { kind: "not-applicable", changeId, detail: mismatch };

  const paymentId = randomUUID();
  const scope = { submissionId: String(change.submission_id), orderId: String(change.order_id) };
  const decision = refusalQuery({
    submissionId: scope.submissionId,
    orderId: scope.orderId,
    shipmentId: String(change.shipment_id),
    registrationId: String(change.registration_id),
    amphoraReturnId: String(change.amphora_return_id),
    agreementVersion: Number(change.agreement_version),
    requestedDate: String(change.requested_date instanceof Date ? change.requested_date.toISOString().slice(0, 10) : change.requested_date).slice(0, 10),
    payLinkLeadTime: false,
    self: changeId,
    // Amphora's state is the approve's own guard (it reads PENDING back);
    // the caller's expectations were checked at request.
    amphoraNotPending: false,
    stateChanged: false,
    moneyMismatch: false,
  });
  const refunded = sql`EXISTS (SELECT 1 FROM method_changes x WHERE x.id = ${changeId}::uuid
                                 AND x.payment_id = ${paymentId}::uuid AND x.refusal IS NOT NULL)`;
  const alert = {
    dedupeKey: `method-change-refunded:${changeId}`,
    subject: `[returns] METHOD CHANGE PAID, THEN REFUSED — refund owed, order ${change.order_id}`,
    body: [
      `The customer paid the pay link of a method change (SELF → Amphora collection), and the`,
      `return was no longer eligible when the payment arrived. The change was NOT made; the`,
      `payment's refund is owed and runs through the refund ledger (payment_refunds).`,
      ``,
      `Order:       ${change.order_id}`,
      `Submission:  ${change.submission_id}`,
      `Change:      ${changeId}`,
      `Payment:     ${paymentId} (${intent})`,
      ``,
      `Why it was refused: method_changes.refusal. Check the refund confirms.`,
    ].join("\n"),
  };
  await writeDb(job).transact([
    ...lifecycleLockPrefix(scope, String(change.shipment_id)),
    sql`SELECT mc.id FROM method_changes mc WHERE mc.id = ${changeId}::uuid FOR UPDATE`,
    sql`
      WITH mc AS (
        SELECT * FROM method_changes x
         WHERE x.id = ${changeId}::uuid AND x.order_id = ${scope.orderId} AND x.payment_id IS NULL
           AND ${changeAwaitingPayment(sql`x`)} AND x.stripe_session_id = ${session.id}
      ),
      d AS (${decision}),
      pay AS (
        INSERT INTO order_payments (id, order_id, stripe_payment_intent, provenance, evidence)
        SELECT ${paymentId}::uuid, mc.order_id, ${intent}, 'portal_checkout',
               ${JSON.stringify({ session: session.id, method_change_id: changeId })}::jsonb
          FROM mc
        RETURNING id, order_id
      ),
      sp AS (
        INSERT INTO submission_payments (submission_id, payment_id, order_id, role, method_change_id)
        SELECT mc.submission_id, pay.id, pay.order_id, 'method_change', mc.id FROM mc, pay
        RETURNING payment_id
      ),
      up AS (
        UPDATE method_changes x
           SET payment_id = pay.id, payment_applied_at = now(), updated_at = now(),
               state = CASE WHEN d.refusal IS NULL THEN 'committed' ELSE 'refused_after_payment' END,
               refusal = d.refusal,
               committed_at = CASE WHEN d.refusal IS NULL THEN now() END
          FROM pay, d
         WHERE x.id = ${changeId}::uuid
        RETURNING x.state
      )
      SELECT assert_true((SELECT count(*) FROM mc) = 0
                         OR ((SELECT count(*) FROM sp) = 1 AND (SELECT count(*) FROM up) = 1),
                         ${`method-change-payment-refused:${changeId}`}) AS ok`,
    ...commitStatements({
      changeId,
      submissionId: scope.submissionId,
      orderId: scope.orderId,
      shipmentId: String(change.shipment_id),
      agreement: change.new_agreement,
    }),
    refundObligationsStatement({
      orderId: scope.orderId,
      paymentIds: [paymentId],
      reason: `method-change:${changeId}`,
      requestedBy: `method-change:${changeId}`,
      onlyIf: refunded,
    }),
    sql`WITH al AS (${opsAlertStatement(alert, refunded)}) SELECT count(*)::int AS n FROM al`,
  ]);

  const [after] = rowsOf(await readQuery(sql`SELECT * FROM method_changes WHERE id = ${changeId}::uuid`));
  if (String(after?.payment_id) !== paymentId) {
    // Another application decided between our read and our lock: answer it.
    return { kind: "duplicate", changeId, state: String(after?.state) };
  }
  const disposition = after.refusal ? "refused_after_payment" : "committed";
  if (disposition === "refused_after_payment") {
    noteQueued(alert);
    await dispatchPaymentRefunds(job, [paymentId], stripeRefundSender);
  } else {
    await afterDecision(job, after);
  }
  return { kind: "applied", changeId, disposition, paymentId };
}

export type PayLinkReport = {
  attached: string[];
  applied: string[];
  expired: string[];
  open: string[];
  failed: Array<{ change: string; error: string }>;
  budgetExhausted: boolean;
};

/** The reconcile (R2-3): run by amphora-sync with its Stripe budget. `mint` is the route's credential per order. */
export async function reconcilePayLinks(
  mint: (orderId: string) => VerifiedOrderId,
  options: { deadline: number; limit?: number }
): Promise<PayLinkReport> {
  const report: PayLinkReport = { attached: [], applied: [], expired: [], open: [], failed: [], budgetExhausted: false };
  const candidates = rowsOf(
    await readQuery(sql`
      SELECT mc.* FROM method_changes mc WHERE ${changeAwaitingPayment(sql`mc`)}
       ORDER BY mc.created_at, mc.id LIMIT ${options.limit ?? 20}`)
  );
  for (const change of candidates) {
    if (Date.now() >= options.deadline) {
      report.budgetExhausted = true;
      break;
    }
    const id = String(change.id);
    try {
      const job = mint(String(change.order_id));
      if (!change.stripe_session_id) {
        if ((await attachPayLink(job, change, { deadline: options.deadline })).attached) report.attached.push(id);
        continue;
      }
      const session = await stripeClient().checkout.sessions.retrieve(String(change.stripe_session_id), undefined, withinBudget(options.deadline));
      if (session.status === "complete") {
        const applied = await applyMethodChangePayment(job, id, session);
        if (applied.kind === "not-applicable") report.failed.push({ change: id, error: applied.detail });
        else report.applied.push(id);
      } else if (session.status === "expired") {
        if (await expireChange(job, change)) report.expired.push(id);
      } else {
        report.open.push(id);
      }
    } catch (error) {
      if (error instanceof StripeBudgetExhausted) {
        report.budgetExhausted = true;
        break;
      }
      report.failed.push({ change: id, error: describeError(error) });
      if (Date.now() >= options.deadline) {
        report.budgetExhausted = true;
        break;
      }
    }
  }
  return report;
}

/** Stripe says the session expired unpaid: the change expires, nothing else changed (C3). */
async function expireChange(job: WriteCapability, change: any): Promise<boolean> {
  const changeId = String(change.id);
  const alert = {
    dedupeKey: `method-change-expired:${changeId}`,
    subject: `[returns] METHOD CHANGE PAY LINK EXPIRED — order ${change.order_id}`,
    body: [
      `The customer did not pay the pay link of a method change (SELF → Amphora collection)`,
      `within 24 hours. Nothing was changed: the return is still self-shipped.`,
      ``,
      `Order:       ${change.order_id}`,
      `Submission:  ${change.submission_id}`,
      `Change:      ${changeId}`,
      ``,
      `If the customer still wants a collection, a NEW change request is needed.`,
    ].join("\n"),
  };
  const [row] = rowsOf(
    await writeDb(job).execute(sql`
      WITH ex AS (
        UPDATE method_changes mc SET state = 'expired', updated_at = now()
         WHERE mc.id = ${changeId}::uuid AND ${changeAwaitingPayment(sql`mc`)}
           AND mc.stripe_session_id = ${String(change.stripe_session_id)} AND mc.payment_id IS NULL
        RETURNING mc.id
      ),
      sup AS (
        UPDATE shipment_effects e SET state = 'superseded', outcome_at = now(), last_error = 'pay link expired'
          FROM ex
         WHERE e.method_change_id = ex.id AND e.kind = 'notify' AND e.command_key = ${payLinkKey(changeId)}
           AND e.state = 'undispatched'
        RETURNING e.id
      ),
      al AS (${opsAlertStatement(alert, sql`EXISTS (SELECT 1 FROM ex)`)})
      SELECT (SELECT count(*) FROM ex)::int AS expired`)
  );
  const expired = Number(row?.expired ?? 0) === 1;
  if (expired) noteQueued(alert);
  return expired;
}
