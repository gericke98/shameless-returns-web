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
import { dictionaries, readLocale } from "@/lib/i18n";
import { lifecycleLockPrefix } from "@/lib/lifecycle/effects";
import { startEffectDispatch } from "@/lib/lifecycle/run";
import { dispatchPaymentRefunds, refundObligationsStatement, stripeRefundSender } from "@/lib/payments/refundLedger";
import { StripeBudgetExhausted, paymentIntentOf, withinBudget } from "@/lib/server/checkoutSettlement";
import type { VerifiedOrderId, WriteCapability } from "@/lib/server/identity";
import { noteQueued, opsAlertStatement } from "@/lib/server/opsAlertOutbox";
import { appEnv } from "@/lib/server/serviceEnv";
import { stripeClient } from "@/lib/stripe";
import { afterDecision } from "./afterCommit";
import { commitStatements } from "./commit";
import { refusalQuery } from "./eligibility";
import { payLinkKey } from "./keys";
import { changeAwaitingPayment, isChangeAwaitingPayment } from "./states";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

/** A Checkout session lives at most 24 h (Stripe's maximum); the pickup lead time allows for it (R2-3). */
export const PAY_LINK_LIFETIME_SECONDS = 24 * 60 * 60;

export const payLinkIdempotencyKey = (changeId: string) => `method-change:${changeId}`;

/** Create (or find, by idempotency key) the change's session and attach it by compare-and-set. */
export async function attachPayLink(job: VerifiedOrderId, change: any): Promise<{ attached: boolean; url: string | null }> {
  if (!isChangeAwaitingPayment(String(change.state))) return { attached: false, url: null };
  if (change.stripe_session_id) return { attached: true, url: change.pay_url ?? null };
  const order = await getOrderByIdFresh(String(change.order_id));
  if (!order) throw new Error(`pay link: order ${change.order_id} is gone`);
  const t = dictionaries[readLocale(order.locale)];
  const session = await stripeClient().checkout.sessions.create(
    {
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
      expires_at: Math.floor(new Date(change.created_at).getTime() / 1000) + PAY_LINK_LIFETIME_SECONDS,
      success_url: `${appEnv().publicUrl}/success?submission=${change.submission_id}`,
      cancel_url: `${appEnv().publicUrl}/`,
    },
    { idempotencyKey: payLinkIdempotencyKey(String(change.id)) }
  );
  const expiresAt = session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null;
  const [row] = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE method_changes mc
         SET stripe_session_id = ${session.id}, pay_url = ${session.url ?? null}, session_expires_at = ${expiresAt}::timestamptz,
             updated_at = now()
       WHERE mc.id = ${change.id}::uuid AND ${changeAwaitingPayment(sql`mc`)} AND mc.stripe_session_id IS NULL
      RETURNING mc.id`)
  );
  if (!row) return { attached: false, url: null };
  await startPayLinkEmail(job, String(change.id));
  return { attached: true, url: session.url ?? null };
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
        if ((await attachPayLink(job, change)).attached) report.attached.push(id);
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
