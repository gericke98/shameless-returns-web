import "server-only";
// The portal's submit (F1 spec §4 `submitReturn`). Wrapped by `customerAction`
// in actions/return.ts, so `ctx.orderId` is the session's order and the client
// sends only its choices: the payout, and the lane it claims. Never the email,
// never an amount, never the order's own data.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getOrderById } from "@/db/queries";
import { getFeeTable } from "@/db/fees";
import { defaultMethodFor, resolveReturnMethod, type ReturnMethod } from "@/lib/returnMethods";
import { loadBasket } from "@/lib/loadBasket";
import { resolveFee } from "@/lib/fees";
import { feeLegsForOrder } from "@/lib/feeLegs";
import type { ProposalRefusal } from "@/lib/submissionProposal";
import { ok, refuse, type HandlerResult } from "@/lib/actionResult";
import type { CustomerContext } from "@/lib/server/actions";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { createStripeUrl } from "@/lib/server/payments";
import { acceptFreeSubmission } from "@/lib/server/submissionScope";
import { persistOrderLocale } from "@/lib/server/returnSubmission";
import { startLifecycle } from "@/lib/lifecycle/run";
import { describeErrorWithStack } from "@/lib/describeError";

export const submitReturnInput = z.strictObject({
  expectedOrderId: z.string(),
  /** Null when no payout step was shown (nothing comes back to the customer). */
  payout: z.enum(["refund", "credit"]).nullable(),
  /** A claim: the server resolves the real lane (`decideMethod`). */
  method: z.enum(["CORREOS", "AMPHORA", "SELF"]),
});

export type SubmitReturnRefusal = ProposalRefusal;

/**
 * What the customer's claimed method actually resolves to, and the return-leg
 * price that decides whether SELF was even on offer.
 *
 * Derived server-side from the order and the fee table, never from the claim —
 * the same rule `createStripeUrl` applies to the amount.
 *
 * `resolveReturnMethod` only needs the fee table to arbitrate a SELF claim —
 * every other case, including no claim at all, resolves from the address
 * alone via `defaultMethodFor`. Short-circuiting there keeps every non-SELF
 * submit exactly as cheap (one `getOrderById`, no basket, no fee lookup) as it
 * was before self-booking existed.
 */
async function decideMethod(id: VerifiedOrderId, claimed: ReturnMethod): Promise<ReturnMethod> {
  const amphoraEnabled = process.env.AMPHORA_INTL_RETURNS_ENABLED === "true";

  if (claimed !== "SELF") {
    const order = await getOrderById(id);
    return defaultMethodFor(order?.shippingCountry, amphoraEnabled);
  }

  const loaded = await loadBasket(id);
  if (!loaded) return "CORREOS";

  const { order, basket } = loaded;
  const feeTable = await getFeeTable();
  // Only `returnLegCents` is read here — the return method is a decision about
  // the parcel coming back, not about where the replacement goes — but the real
  // legs are passed rather than sameZone so that a later reader of
  // `outboundLegCents` on this path gets the truth rather than a plausible
  // wrong number.
  const legs = feeLegsForOrder(feeTable, order);
  const { returnLegCents } = resolveFee(legs, basket);

  return resolveReturnMethod(claimed, order.shippingCountry, amphoraEnabled, returnLegCents);
}

/**
 * The submit was refused before anything was booked or charged. The portal's
 * own gate (lib/portalWizard) should make that unreachable, so reaching it
 * means the client and server drifted: ops hears about it durably, since
 * Vercel keeps the server log about a day.
 */
async function alertSubmitRefused(id: VerifiedOrderId, isCredit: boolean | null, reason: SubmitReturnRefusal) {
  console.error(`submitReturn: submit refused for order ${id}: ${reason}`);
  try {
    await enqueueOpsAlert({
      dedupeKey: `submit-refused:${id}:${new Date().toISOString().slice(0, 13)}`,
      subject: `RETURN SUBMIT REFUSED — order ${id}`,
      body: [
        `The customer pressed submit on order ${id} and it was refused before`,
        `anything was booked or charged (${reason}). The portal told them why.`,
        ``,
        `Payout sent by the browser: ${isCredit === null ? "none" : isCredit ? "store credit" : "card refund"}`,
        ``,
        `Check whether they retried successfully (a return_submissions row`,
        `after this alert). If not, reach out.`,
      ].join("\n"),
    });
  } catch (alertError) {
    console.error("Could not queue the submit-refused alert:", describeErrorWithStack(alertError));
  }
}

export async function submitReturnHandler(
  ctx: CustomerContext,
  input: Omit<z.infer<typeof submitReturnInput>, "expectedOrderId">
): Promise<HandlerResult<{ navigate: string }, SubmitReturnRefusal>> {
  const id = ctx.orderId;
  const isCredit = input.payout === null ? null : input.payout === "credit";

  // Before the payment branch, so it covers BOTH outcomes: the free path
  // continues below, and the paid path goes to Stripe and comes back through
  // the webhook, which reads the column from the database.
  await persistOrderLocale(id);

  // The lane is decided server-side and saved ON THE SUBMISSION by
  // createStripeUrl (its `return_method`): the webhook and the lifecycle read
  // it from there, so nothing has to survive the Stripe redirect on the order.
  const method = await decideMethod(id, input.method);

  // Whether the customer owes anything is decided server-side, inside
  // createStripeUrl, which also saves the agreement as a submission. A null
  // URL means nothing to pay; the submission is then accepted right here.
  const checkout = await createStripeUrl(id, isCredit, method);
  if (!checkout.ok) {
    await alertSubmitRefused(id, isCredit, checkout.reason);
    if (checkout.reason === "payout-required") {
      // The server's basket is the truth, and this tab's may be stale (another
      // tab changed the selection). Revalidating sends the stored selection
      // back with this same response, so the portal re-derives "is a payout
      // owed" from the data the server just refused on, not from its own copy.
      revalidatePath("/", "layout");
    }
    return refuse(checkout.reason);
  }
  if (checkout.url) return ok({ navigate: checkout.url });

  // Nothing to pay: record intent (processing + its shipment + the lane's
  // planned effects, one statement), then start the lifecycle run that does the
  // work. The customer is sent to /success either way: once intent is
  // recorded, lifecycle recovery (B7) starts a run that did not start here.
  const submission = checkout.submission;
  const accepted = await acceptFreeSubmission(submission);
  if (!accepted) {
    throw new Error(`submission ${submission.id} could not be accepted (no longer awaiting)`);
  }
  try {
    await startLifecycle(id, submission.id, accepted.generation);
  } catch (error) {
    console.error(`submitReturn: lifecycle not started for submission ${submission.id} (recovery owns it):`, describeErrorWithStack(error));
  }
  return ok({ navigate: "/success" });
}
