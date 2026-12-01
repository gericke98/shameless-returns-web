import { alertOps } from "@/lib/server/opsAlert";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import type { PaidOutcome } from "@/db/submissions";
import { verifiedByStripeSignature, type VerifiedOrderId } from "@/lib/server/identity";
import { acceptPaidSubmission, submissionOf } from "@/lib/server/submissionScope";
import { startLifecycle } from "@/lib/lifecycle/run";
import { awaitsLifecycle } from "@/lib/submissionStates";
import db, { writeDb } from "@/db/drizzle";
import { getOrderById, getOrderByIdFresh } from "@/db/queries";
import { orders } from "@/db/schema";
import { parseCheckoutMetadata } from "@/lib/checkoutMetadata";
import { stripeClient } from "@/lib/stripe";
import { stripeWebhookEnv } from "@/lib/server/serviceEnv";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { describeError, describeErrorWithStack } from "@/lib/describeError";

/** The webhook records intent and starts the lifecycle run; the Shopify ->
 *  carrier -> Postmark chain runs in Workflow steps, not here. The headroom is
 *  kept: a timeout here is worse, since Stripe has already taken the money. */
export const maxDuration = 60;

/**
 * Tell a human that we took the money and this delivery recorded no return.
 *
 * Reached only when the delivery failed before or while recording intent (the
 * submission lookup or the accept statement threw). The accept is ONE
 * statement, so either the submission moved to `processing` with its shipment
 * and planned effects — and the lifecycle owns it from there (recovery starts
 * a run that did not start) — or nothing moved. This handler answers 200, so
 * Stripe will not redeliver: a human reads which of the two happened.
 *
 * Order #310741 lived ten days paid with no return because the only trace was
 * a `console.error`; this alert carries what a human needs to act without
 * reconstructing it: which order, which customer, how much, the PaymentIntent.
 * Best-effort throughout — it must never throw over the failure it reports.
 */
async function alertPaidButNoReturn(
  id: string,
  session: Stripe.Checkout.Session,
  paymentIntentId: string | null,
  reason: unknown
): Promise<void> {
  try {
    let order: Awaited<ReturnType<typeof getOrderById>> | null = null;
    try {
      order = await getOrderByIdFresh(id);
    } catch {
      // Reporting beats accuracy here: an alert naming only the raw id is far
      // better than no alert because the lookup that failed a moment ago is
      // still failing.
    }

    const amount =
      typeof session.amount_total === "number"
        ? (session.amount_total / 100).toFixed(2)
        : "unknown";
    const currency = (session.currency ?? "eur").toUpperCase();
    const detail =
      reason === undefined || reason === null ? "unknown" : describeError(reason);

    await alertOps(
      `[returns] PAID BUT NO RETURN — ${order?.orderNumber ?? `order ${id}`}`,
      [
        `The customer's card was charged and this webhook delivery failed before`,
        `it could record the return.`,
        ``,
        `Order:     ${order?.orderNumber ?? "(unknown)"} (id ${id})`,
        `Customer:  ${order?.email ?? "(unknown)"}`,
        `Country:   ${order?.shippingCountry ?? "(unknown)"}`,
        `Charged:   ${amount} ${currency}`,
        `Session:   ${session.id}`,
        `Refund:    ${paymentIntentId ?? "(no PaymentIntent on the session)"}`,
        ``,
        `Failure:   ${detail}`,
        ``,
        `Check the order's submission for this session (return_submissions):`,
        `  - processing or later: the return WAS recorded and its lifecycle owns`,
        `    it — do not refund and do not re-run;`,
        `  - still awaiting_payment: nothing was recorded. Stripe will not`,
        `    redeliver (we answered 200): honour it by hand or refund it —`,
        `    not both, and do not let the customer pay twice.`,
      ].join("\n")
    );
  } catch (alertError) {
    console.error("Could not raise the paid-but-no-return alert:", describeErrorWithStack(alertError));
  }
}

/**
 * Start (or find) the submission's lifecycle run. A failure is logged only:
 * intent is recorded, so lifecycle recovery (B7) starts the run; Stripe still
 * gets its 200.
 */
async function startRun(id: VerifiedOrderId, submissionId: string, generation: number) {
  try {
    await startLifecycle(id, submissionId, generation);
  } catch (error) {
    console.error(`Stripe webhook: lifecycle not started for submission ${submissionId} (recovery owns it):`, describeErrorWithStack(error));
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

/**
 * A paid session that names no submission (S3 R3): nothing is confirmed.
 * Through the outbox, keyed on the session: a redelivery is one alert.
 */
async function alertPaymentUnbound(
  orderId: string,
  session: Stripe.Checkout.Session,
  paymentIntentId: string | null
) {
  await enqueueOpsAlert({
    dedupeKey: `payment-unbound:${session.id}`,
    subject: `[returns] PAID, BOUND TO NO SUBMISSION — order ${orderId}`,
    body: [
      `Stripe took a payment for order ${orderId} on a checkout session that names no`,
      `submission — a session from before 2026-10-30, whose confirmation path no longer`,
      `exists. NO return was created and nothing was confirmed.`,
      ``,
      `Session:        ${session.id}`,
      `Payment intent: ${paymentIntentId ?? "(none)"}`,
      `Amount:         ${((session.amount_total ?? 0) / 100).toFixed(2)} ${String(session.currency ?? "").toUpperCase()}`,
      ``,
      `Nothing was refunded automatically. Refund this payment in Stripe, or have the`,
      `customer submit the return again in the portal — do not do both.`,
    ].join("\n"),
  });
}

export async function POST(req: Request) {
  const body = await req.text();
  const signature = (await headers()).get("stripe-signature");

  if (!signature) {
    return NextResponse.json(
      { error: "No signature found in request" },
      { status: 400 }
    );
  }

  try {
    const event = stripeClient().webhooks.constructEvent(
      body,
      signature,
      stripeWebhookEnv().webhookSecret
    );
    const session = event.data.object as Stripe.Checkout.Session;

    if (event.type === "checkout.session.completed") {
      const metadata = parseCheckoutMetadata(session.metadata);
      if (!metadata) {
        return new NextResponse("Metadata is required", { status: 400 });
      }
      // The signature over this event was verified by `constructEvent` above,
      // so the order its metadata names is one Stripe vouches we created this
      // checkout for (F1 spec §1): the credential for every write below.
      const id = verifiedByStripeSignature(metadata);
      const paymentIntentId =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id ?? null;
      // Una vez se ha procesado el pago vamos con los siguientes pasos
      try {
        const submissionId = metadata.submissionId;
        if (!submissionId) {
          // A session with no submission was created before S1 (2026-10-30).
          // Its path is deleted (S3 R3): it confirmed whatever the rows said
          // when the money arrived. Such a session expired within 24 hours of
          // S1's deploy, and the drain was checked before this shipped
          // (scripts/check-legacy-stripe-sessions.ts). One that still pays is
          // bound to nothing: confirm nothing, and put it in front of a human —
          // as a payment for a superseded checkout is.
          await alertPaymentUnbound(id, session, paymentIntentId);
          return NextResponse.json({ received: true });
        }
        // The submission must be THIS order's: a submission id alone is not
        // a capability (F1 spec §1). One the order does not own is reported
        // exactly like one that does not exist.
        const submission = await submissionOf(id, submissionId);
        // Accept only the payment this submission asked for: this session,
        // this amount, EUR, paid.
        const outcome: PaidOutcome = submission
          ? await acceptPaidSubmission(submission, {
              sessionId: session.id,
              amountTotal: session.amount_total ?? null,
              currency: session.currency ?? null,
              paymentStatus: session.payment_status ?? null,
              paymentIntent: paymentIntentId,
            })
          : { kind: "unknown-submission" };

        // A redelivery of a payment already taken: nothing is accepted twice.
        // A submission still in `processing` may be one whose first delivery
        // died between intent and starting its run, so the redelivery starts
        // it — idempotent per generation (lib/lifecycle/run.ts): if the run
        // exists, this finds it.
        if (outcome.kind === "duplicate") {
          if (submission && awaitsLifecycle(outcome.state)) {
            await startRun(id, submission.id, outcome.generation);
          }
          return NextResponse.json({ received: true });
        }
        if (outcome.kind !== "accepted" || !submission) {
          await alertPaymentNotConfirmed(
            id,
            session,
            paymentIntentId,
            outcome.kind === "accepted" ? { kind: "unknown-submission" } : outcome
          );
          return NextResponse.json({ received: true });
        }

        // The order's payment is the ACCEPTED one — stored only now, so paying
        // an old checkout cannot overwrite it. A cancellation refunds this
        // intent without a human searching Stripe by hand.
        if (paymentIntentId) {
          try {
            await writeDb(id)
              .update(orders)
              .set({ stripePaymentIntent: paymentIntentId })
              .where(eq(orders.id, id));
          } catch (error) {
            console.error(`Could not store payment intent for order ${id}:`, describeErrorWithStack(error));
          }
        }

        // Intent is recorded (processing + shipment + the agreed lane's planned
        // effects, one statement). The lifecycle run does the rest: the Shopify
        // return, the booking, the email.
        await startRun(id, submission.id, outcome.generation);
      } catch (error) {
        // Before intent was recorded (the submission lookup or the accept
        // itself failed), or while alerting: the payment is taken and this
        // delivery recorded nothing we can rely on.
        console.error("Error in order processing:", describeErrorWithStack(error));
        await alertPaidButNoReturn(id, session, paymentIntentId, error);
      }

      return NextResponse.json({ received: true });
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("Webhook error:", describeErrorWithStack(err));
    return NextResponse.json(
      {
        error: `Webhook error: ${
          describeError(err)
        }`,
      },
      { status: 400 }
    );
  }
}
