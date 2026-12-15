import "server-only";
// The portal's submit (F1 spec §4 `submitReturn`). Wrapped by `customerAction`
// in actions/return.ts, so `ctx.orderId` is the session's order and the client
// sends only its choices: the payout, and the lane it claims. Never the email,
// never an amount, never the order's own data.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getOrderById, getOrderDeliveries } from "@/db/queries";
import { returnWindow } from "@/lib/returnWindow";
import { defaultMethodFor, resolveReturnMethod, type ReturnMethod } from "@/lib/returnMethods";
import { loadBasket, type PricedBasket } from "@/lib/loadBasket";
import type { IncompleteBasket } from "@/lib/basket";
import { resolveFee } from "@/lib/fees";
import { VariantFactsUnreadable } from "@/lib/variantFacts";
import type { ShownTerms } from "@/lib/shownTerms";
import { confirmSubmission, revertFinalOrder } from "@/lib/submissionConfirmation";
import type { ProposalRefusal } from "@/lib/submissionProposal";
import { ok, refuse, refuseWith, type HandlerResult } from "@/lib/actionResult";
import type { CustomerContext } from "@/lib/server/actions";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { alertOps } from "@/lib/server/opsAlert";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { createStripeUrl } from "@/lib/server/payments";
import { acceptFreeSubmission } from "@/lib/server/submissionScope";
import {
  createReturnShipment,
  persistOrderLocale,
  persistReturnMethod,
} from "@/lib/server/returnSubmission";
import { describeError, describeErrorWithStack } from "@/lib/describeError";

const cents = z.number().int();
const methodSchema = z.enum(["CORREOS", "AMPHORA", "SELF"]);

/** What the customer was shown when they pressed submit (lib/shownTerms.ts). It can only block. */
const shownTermsSchema = z.strictObject({
  selfBooked: z.boolean(),
  tender: z.enum(["refund", "credit"]),
  returnLegCents: cents,
  outboundLegCents: cents,
  feeCents: cents,
  payoutCents: cents,
  netCents: cents,
  lines: z.array(
    z.strictObject({
      productsorderId: z.number().int(),
      action: z.string(),
      quantity: z.number().int(),
      replacementVariantGid: z.string().nullable(),
      returnedCents: cents,
      replacementCents: cents,
    })
  ),
});

export const submitReturnInput = z.strictObject({
  expectedOrderId: z.string(),
  /** Null when no payout step was shown (nothing comes back to the customer). */
  payout: z.enum(["refund", "credit"]).nullable(),
  /** A claim: the server resolves the real lane (`decideMethod`). */
  method: methodSchema,
  /** R5: the terms on screen. Any difference from the server's → `terms-changed`. */
  shownTerms: shownTermsSchema,
});

/** `outside-window` / `no-delivery-date`: the return window (lib/returnWindow.ts)
 *  is checked again here, because a customer with an earlier return keeps
 *  portal access after the window closes and must not start a new one.
 *  `unpriceable`: a selected line lacks a fact its valuation needs (V4).
 *  `facts-unreadable`: Shopify could not be read; try again. */
export type SubmitReturnRefusal = ProposalRefusal | "outside-window" | "no-delivery-date" | "unpriceable" | "facts-unreadable";

/**
 * What the customer's claimed method actually resolves to, from the ONE
 * valuation this submit made (V4): the return-leg price that decides whether
 * SELF was even on offer comes from the same basket, facts and fee table the
 * agreement is built from, never from a second read.
 *
 * Derived server-side from the order and the fee table, never from the claim —
 * the same rule `createStripeUrl` applies to the amount.
 */
function decideMethod(loaded: PricedBasket, claimed: ReturnMethod): ReturnMethod {
  const amphoraEnabled = process.env.AMPHORA_INTL_RETURNS_ENABLED === "true";
  const { order } = loaded;
  if (claimed !== "SELF") return defaultMethodFor(order.shippingCountry, amphoraEnabled);
  // Only `returnLegCents` is read here — the return method is a decision about
  // the parcel coming back, not about where the replacement goes.
  const { returnLegCents } = resolveFee(loaded.legs, loaded.valuation);
  return resolveReturnMethod(claimed, order.shippingCountry, amphoraEnabled, returnLegCents);
}

/**
 * A selected line cannot be valued from its own facts (V4, rev 3 R4): one
 * durable alert per line and fact, through the outbox, keyed so a retry or a
 * second tab does not repeat it. This REPLACES the generic "submit refused"
 * alert for the case: nothing drifted, a fact is missing.
 */
async function alertUnpriceable(id: VerifiedOrderId, orderNumber: string | null, basket: IncompleteBasket) {
  console.error(`submitReturn: order ${id} has lines that cannot be priced: ${JSON.stringify(basket.failures)}`);
  for (const { id: lineId, failure } of basket.failures) {
    const variant = failure.variantId ?? "-";
    try {
      await enqueueOpsAlert({
        dedupeKey: `unpriceable:${id}:${lineId}:${variant}:${failure.role}:${failure.reason}`,
        subject: `RETURN CANNOT BE PRICED — ${orderNumber ?? `order ${id}`}`,
        body: [
          `The customer pressed submit on order ${orderNumber ?? id} (id ${id}) and one`,
          `selected line could not be valued from Shopify's facts, so nothing was`,
          `booked, saved or charged. The portal asked them to write to us.`,
          ``,
          `Line (productsorder id): ${lineId}`,
          `Variant:                 ${variant}`,
          `Which fact:              ${failure.role}`,
          `Reason:                  ${failure.reason}`,
          ``,
          `Nothing was guessed. Check the variant in Shopify (deleted? no weight?`,
          `no price? moved to another product?) and handle the return by hand.`,
        ].join("\n"),
      });
    } catch (alertError) {
      console.error("Could not queue the unpriceable alert:", describeErrorWithStack(alertError));
    }
  }
}

/**
 * The free lane's equivalent of the webhook's `alertPaidButNoReturn`.
 *
 * Order #311174, 2026-08-12 07:39:36Z: the Shopify return was created, the
 * Correos booking failed, and the customer was sent to /success. The only
 * trace was a `console.error` in logs Vercel keeps for about an hour, so this
 * surfaced eight days later, from the customer, and by then the reason Correos
 * refused was long gone.
 *
 * There is no charge to refund here — that is the whole difference from the
 * paid path — but the customer is in a worse position than an untouched one:
 * they believe the return is booked. So the alert has to say that plainly,
 * because nobody should be waiting for them to complain.
 *
 * Best effort, and never allowed to throw: this is already the failure path,
 * and the customer must still be sent to /success.
 */
async function alertReturnWithoutLabel(id: VerifiedOrderId, detail: string) {
  try {
    let order: Awaited<ReturnType<typeof getOrderById>> | null = null;
    try {
      order = await getOrderById(id);
    } catch {
      // An alert naming only the raw id beats no alert because the lookup that
      // just failed is still failing.
    }

    await alertOps(
      `[returns] NO LABEL — ${order?.orderNumber ?? `order ${id}`}`,
      [
        `A return was submitted and no carrier booking exists for it.`,
        ``,
        `Order:     ${order?.orderNumber ?? "(unknown)"} (id ${id})`,
        `Customer:  ${order?.email ?? "(unknown)"}`,
        `Country:   ${order?.shippingCountry ?? "(unknown)"}`,
        `Postcode:  ${order?.shippingZip ?? "(unknown)"}`,
        ``,
        `Failure:   ${detail}`,
        ``,
        `Nothing was charged. The customer was still shown /success, so they`,
        `believe the return is booked and will not necessarily write in —`,
        `do not wait for them to.`,
        ``,
        `The revert refuses any row that already carries a Shopify return, so`,
        `the return is probably live with no label against it. Check the order,`,
        `then re-run the booking — a fresh label is a real, uncancellable`,
        `parcel, so book exactly one and email it.`,
      ].join("\n")
    );
  } catch (alertError) {
    console.error("Could not raise the no-label alert:", describeErrorWithStack(alertError));
  }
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
): Promise<HandlerResult<{ navigate: string }, SubmitReturnRefusal, { terms: ShownTerms }>> {
  const id = ctx.orderId;
  const isCredit = input.payout === null ? null : input.payout === "credit";

  // The window, before anything is written, booked or charged. A failed
  // Shopify read throws: the customer is told to try again, never refused.
  const window = returnWindow(await getOrderDeliveries(id), new Date());
  if (window.kind === "closed") return refuse("outside-window");
  if (window.kind === "no-delivery-date") return refuse("no-delivery-date");

  // Before the payment branch, so it covers BOTH outcomes: the free path
  // continues below, and the paid path goes to Stripe and comes back through
  // the webhook, which reads the column from the database.
  await persistOrderLocale(id);

  // ONE valuation for this proposal (V4): the order, the facts of the exact
  // variants selected, and one fee table. Every money decision below — SELF
  // eligibility, the agreement, the charge — reads it.
  let loaded;
  try {
    loaded = await loadBasket(id);
  } catch (error) {
    // Shopify could not answer: a temporary failure, never a fallback, and no
    // per-line alert (no fact is known to be missing).
    if (error instanceof VariantFactsUnreadable) {
      console.error(`submitReturn: variant facts unreadable for order ${id}: ${error.message}`);
      return refuse("facts-unreadable");
    }
    throw error;
  }
  if (!loaded || !loaded.valuation.hasItems) {
    await alertSubmitRefused(id, isCredit, "nothing-selected");
    return refuse("nothing-selected");
  }
  if (loaded.valuation.kind === "incomplete") {
    await alertUnpriceable(id, loaded.order.orderNumber ?? null, loaded.valuation);
    return refuse("unpriceable");
  }
  const priced = loaded as PricedBasket;

  // Resolved and persisted before createStripeUrl for the same reason as the
  // locale above: the webhook has no session and no client state, so the row
  // is the only channel that survives the redirect.
  let method = decideMethod(priced, input.method);
  // If the write did not land, the webhook cannot know the customer chose SELF
  // — it will read a null column and book the address-derived lane. Pricing
  // must follow the lane we will actually book, or the customer pays the
  // outbound leg only and then gets a full Correos/Amphora booking on top.
  if (!(await persistReturnMethod(id, method)) && method === "SELF") {
    method = defaultMethodFor(priced.order.shippingCountry, process.env.AMPHORA_INTL_RETURNS_ENABLED === "true");
  }

  // Whether the customer owes anything is decided server-side, inside
  // createStripeUrl, which also saves the agreement as a submission. A null
  // URL means nothing to pay; the submission is then accepted right here.
  const checkout = await createStripeUrl(id, priced, isCredit, method, input.shownTerms);
  if (!checkout.ok) {
    if (checkout.reason === "terms-changed") {
      // Not drift: the customer's screen is older than the server's terms
      // (another tab, a price change, a method SELF could not keep). Nothing
      // was saved or charged. The page is revalidated so it re-renders the
      // stored selection, and the server's terms travel back for the customer
      // to confirm again.
      revalidatePath("/", "layout");
      return refuseWith("terms-changed", { terms: checkout.terms });
    }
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

  const submission = checkout.submission;
  try {
    // Nothing to pay.
    if (!(await acceptFreeSubmission(submission))) {
      throw new Error(`submission ${submission.id} could not be accepted (no longer awaiting)`);
    }
    // First update the database
    await confirmSubmission(submission);
    // Then create the return shipment (Correos label, Amphora collection, or self-booked)
    const statusLabel = await createReturnShipment(id, method);
    if (statusLabel !== 200) {
      // If label creation fails, undo database changes
      await revertFinalOrder(id);
      console.error("Failed to create shipping label");
      await alertReturnWithoutLabel(id, `carrier booking returned ${statusLabel}`);
    }
  } catch (error) {
    console.error("Error in order processing:", describeErrorWithStack(error));
    const detail = describeError(error);
    // Attempt to undo database changes if there was an error
    try {
      await revertFinalOrder(id);
      await alertReturnWithoutLabel(id, detail);
    } catch (undoError) {
      console.error("Failed to revert database changes:", describeErrorWithStack(undoError));
      // Worse than the original failure: our records now disagree with
      // reality as well. Say so, rather than reporting only the first error.
      await alertReturnWithoutLabel(
        id,
        `${detail} — AND the revert then failed (${
          describeError(undoError)
        }), so the database may be inconsistent`
      );
    }
  }
  return ok({ navigate: "/success" });
}
