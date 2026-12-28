import "server-only";
// The portal's submit (F1 spec §4 `submitReturn`). Wrapped by `customerAction`
// in actions/return.ts, so `ctx.orderId` is the session's order and the client
// sends only its choices: the payout, and the lane it claims. Never the email,
// never an amount, never the order's own data.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getOrderDeliveries } from "@/db/queries";
import { returnWindow } from "@/lib/returnWindow";
import { admitLaneClaims, defaultMethodFor, type ReturnMethodRefusal } from "@/lib/returnMethods";
import { loadBasket, type PricedBasket } from "@/lib/loadBasket";
import type { IncompleteBasket } from "@/lib/basket";
import { VariantFactsUnreadable } from "@/lib/variantFacts";
import type { ShownTerms } from "@/lib/shownTerms";
import type { ProposalRefusal } from "@/lib/submissionProposal";
import { ok, refuse, refuseWith, type HandlerResult } from "@/lib/actionResult";
import type { CustomerContext } from "@/lib/server/actions";
import type { VerifiedOrderId } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { createStripeUrl } from "@/lib/server/payments";
import { acceptFreeSubmission, commandSubmission, loadSubmission } from "@/lib/server/submissionScope";
import { checkoutFor } from "@/lib/server/payments";
import { sameSubmitRequest, shownTermsClaim, submitRequest, type SubmitRequest } from "@/lib/submitCommand";
import { isAwaitingPayment, isSubmittedCommand } from "@/lib/submissionStates";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { agreementEmailLocale, persistOrderLocale } from "@/lib/server/returnSubmission";
import { startLifecycle } from "@/lib/lifecycle/run";
import { describeErrorWithStack } from "@/lib/describeError";

const methodSchema = z.enum(["CORREOS", "AMPHORA", "SELF"]);

export const submitReturnInput = z.strictObject({
  expectedOrderId: z.string(),
  /** Null when no payout step was shown (nothing comes back to the customer). */
  payout: z.enum(["refund", "credit"]).nullable(),
  /**
   * F4-2 R5: the wizard's submit command, minted once per selection on the
   * summary step. A repeat with the same id answers from what the first one
   * stored — never a second intent, never a second checkout.
   */
  commandId: z.string().uuid(),
  /**
   * A claim, sent only by a tab opened before the method choice was removed
   * (17 Dec 2026): the address decides the lane, and "SELF" is refused
   * (`admitLaneClaims`). Kept in the schema so such a tab gets that clear
   * refusal rather than `invalid-input`.
   */
  method: methodSchema.optional(),
  /** R5: the terms on screen. Any difference from the server's → `terms-changed`. */
  shownTerms: shownTermsClaim,
});

/** `outside-window` / `no-delivery-date`: the return window (lib/returnWindow.ts)
 *  is checked again here, because a customer with an earlier return keeps
 *  portal access after the window closes and must not start a new one. A
 *  replayed command is answered from what it stored, before the window
 *  (plan 2026-12-16 M10).
 *  `unpriceable`: a selected line lacks a fact its valuation needs (V4).
 *  `facts-unreadable`: Shopify could not be read; try again. */
export type SubmitReturnRefusal =
  | ProposalRefusal
  | ReturnMethodRefusal
  /** R5: this command id was used for different terms. */
  | "command-reused"
  /** Q2: this command's submission was cancelled, abandoned or superseded: the wizard mints a new one. */
  | "command-spent"
  | "outside-window"
  | "no-delivery-date"
  | "unpriceable"
  | "facts-unreadable";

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

/** Where the customer goes once intent is recorded: that submission's page (§2, a UUID). */
const successOf = (submissionId: string) => `/success?submission=${encodeURIComponent(submissionId)}`;

/**
 * Accept a proposal that needs no payment, then start its lifecycle run. The
 * customer is sent to /success either way: once intent is recorded, lifecycle
 * recovery (B7) starts a run that did not start here.
 */
async function acceptFree(id: VerifiedOrderId, submission: VerifiedSubmission) {
  const accepted = await acceptFreeSubmission(submission);
  if (!accepted) {
    // The acceptance is a CAS: a concurrent repeat of the same command (R5)
    // won it. Its submission's state is the answer.
    const now = await loadSubmission(submission);
    if (now && isSubmittedCommand(now.submission.state)) return ok({ navigate: successOf(submission.id) });
    throw new Error(`submission ${submission.id} could not be accepted (no longer awaiting)`);
  }
  try {
    await startLifecycle(id, submission.id, accepted.generation);
  } catch (error) {
    console.error(`submitReturn: lifecycle not started for submission ${submission.id} (recovery owns it):`, describeErrorWithStack(error));
  }
  return ok({ navigate: successOf(submission.id) });
}

/**
 * R5 / Q2: answer a command that already has its submission, from the phase
 * that submission persisted — never by doing the work a second time:
 *   - a different request under the same id → `command-reused`. D12-A (plan
 *     2026-12-16 Rev 3): judged against the canonical request the command
 *     STORED with its proposal (lib/submitCommand.ts) — never by routing,
 *     fees, the language or the return window recomputed now;
 *   - awaiting payment → its stored Checkout URL; with no session yet (the
 *     first create died before it attached), the creation resumes from the
 *     stored agreement under the same idempotency key; a free proposal whose
 *     acceptance never ran is accepted now;
 *   - intent recorded (processing, accepted, failed) → its /success page;
 *   - anything else (cancelled, abandoned, superseded) → `command-spent`.
 */
async function replayCommand(
  id: VerifiedOrderId,
  stored: NonNullable<Awaited<ReturnType<typeof commandSubmission>>>,
  request: SubmitRequest
): Promise<HandlerResult<{ navigate: string }, SubmitReturnRefusal>> {
  if (!sameSubmitRequest(stored.request, request)) return refuse("command-reused");

  if (isSubmittedCommand(stored.state)) return ok({ navigate: successOf(stored.submission.id) });
  if (!isAwaitingPayment(stored.state)) return refuse("command-spent");
  if (stored.stripeSessionUrl) return ok({ navigate: stored.stripeSessionUrl });
  if (stored.stripeChargeCents === 0) return acceptFree(id, stored.submission);
  const checkout = await checkoutFor(id, stored.submission);
  if (!checkout.ok) return refuse(checkout.reason);
  if (!checkout.url) throw new Error(`checkout for submission ${stored.submission.id} returned no URL`);
  return ok({ navigate: checkout.url });
}

export async function submitReturnHandler(
  ctx: CustomerContext,
  input: Omit<z.infer<typeof submitReturnInput>, "expectedOrderId">
): Promise<SubmitAnswer> {
  const id = ctx.orderId;
  // D12-A: the customer's request, canonical — what a replay is judged by.
  const request = submitRequest(input);

  // R5: the FIRST step, before any selection check or checkout settlement —
  // a repeated command is answered from what it stored (plan 2026-12-16 M10:
  // before the window, so an agreement made inside it keeps its answer).
  const replayed = await commandSubmission(id, input.commandId);
  if (replayed) return replayCommand(id, replayed, request);

  const proposed = await proposeNew(id, input, request);
  if ("answer" in proposed) return proposed.answer;

  // Refused — but a concurrent duplicate of THIS command may have stored its
  // submission since the lookup above (UNIQUE (order_id, command_id)), and
  // that decided the command: whatever this one was refused for (the insert
  // lost, or the basket, the window or the terms read differently after the
  // winner), it answers as the winner's replay — its request, its terms, its
  // language (Codex r2 B6). Only a command nothing stored reports its refusal.
  const winner = await commandSubmission(id, input.commandId);
  if (winner) return replayCommand(id, winner, request);
  return proposed.refused();
}

type SubmitAnswer = HandlerResult<{ navigate: string }, SubmitReturnRefusal, { terms: ShownTerms }>;

/**
 * Propose a command that stored nothing when it was looked up: its answer, or
 * its refusal — which the caller reports (`refused`: the alert, the
 * revalidation, the reason) only when no winner of the same command exists.
 */
async function proposeNew(
  id: VerifiedOrderId,
  input: Omit<z.infer<typeof submitReturnInput>, "expectedOrderId">,
  request: SubmitRequest
): Promise<{ answer: SubmitAnswer } | { refused: () => Promise<SubmitAnswer> }> {
  const isCredit = input.payout === null ? null : input.payout === "credit";
  const refusal = (reason: Exclude<SubmitReturnRefusal, "terms-changed">, report: () => Promise<unknown> = async () => {}) => ({
    refused: async (): Promise<SubmitAnswer> => {
      await report();
      return refuse(reason);
    },
  });

  // The lanes the request names — the legacy claim AND the shown terms' — are
  // judged first, in one decision (lib/returnMethods.ts `admitLaneClaims`).
  // SELF (withdrawn 17 Dec 2026) in either place is refused before anything is
  // read, written, booked or charged; the only write is the refusal alert.
  const admitted = admitLaneClaims(input.method, input.shownTerms);
  if ("refusal" in admitted) return refusal(admitted.refusal, () => alertSubmitRefused(id, isCredit, admitted.refusal));
  const shown: ShownTerms = admitted.shown;

  // The window, before anything is written, booked or charged. A failed
  // Shopify read throws: the customer is told to try again, never refused.
  const window = returnWindow(await getOrderDeliveries(id), new Date());
  if (window.kind === "closed") return refusal("outside-window");
  if (window.kind === "no-delivery-date") return refusal("no-delivery-date");

  // D11-A: the agreement's email language, negotiated ONCE, here, and saved
  // with the proposal by createStripeUrl (the submission's `email_locale`):
  // the webhook, the lifecycle's emails and the Checkout lines read it there.
  // The order keeps it only as its default (persistOrderLocale).
  const emailLocale = await agreementEmailLocale();
  await persistOrderLocale(id, emailLocale);

  // ONE valuation for this proposal (V4): the order, the facts of the exact
  // variants selected, and one fee table. Every money decision below — the
  // agreement, the charge — reads it.
  let loaded;
  try {
    loaded = await loadBasket(id);
  } catch (error) {
    // Shopify could not answer: a temporary failure, never a fallback, and no
    // per-line alert (no fact is known to be missing).
    if (error instanceof VariantFactsUnreadable) {
      console.error(`submitReturn: variant facts unreadable for order ${id}: ${error.message}`);
      return refusal("facts-unreadable");
    }
    throw error;
  }
  if (!loaded || !loaded.valuation.hasItems) {
    return refusal("nothing-selected", () => alertSubmitRefused(id, isCredit, "nothing-selected"));
  }
  if (loaded.valuation.kind === "incomplete") {
    const { order, valuation } = loaded;
    return refusal("unpriceable", () => alertUnpriceable(id, order.orderNumber ?? null, valuation));
  }
  const priced = loaded as PricedBasket;

  // The lane of a new return: its address decides (lib/returnMethods). It is
  // saved ON THE SUBMISSION by createStripeUrl (its `return_method`): the
  // webhook and the lifecycle read it from there, and no order-level copy is
  // written (F4: the lane is the submission's, plan 2026-12-16 Rev 6 R6-3).
  const method = defaultMethodFor(priced.order.shippingCountry, process.env.AMPHORA_INTL_RETURNS_ENABLED === "true");

  // Whether the customer owes anything is decided server-side, inside
  // createStripeUrl, which also saves the agreement as a submission. A null
  // URL means nothing to pay; the submission is then accepted right here.
  const checkout = await createStripeUrl(id, priced, isCredit, method, shown, {
    id: input.commandId,
    request,
    emailLocale,
  });
  if (!checkout.ok) {
    if (checkout.reason === "terms-changed") {
      // Not drift: the customer's screen is older than the server's terms
      // (another tab, a price change, a lane that changed). Nothing
      // was saved or charged. The page is revalidated so it re-renders the
      // stored selection, and the server's terms travel back for the customer
      // to confirm again.
      const { terms } = checkout;
      return {
        refused: async () => {
          revalidatePath("/", "layout");
          return refuseWith("terms-changed", { terms });
        },
      };
    }
    const { reason } = checkout;
    return refusal(reason, async () => {
      await alertSubmitRefused(id, isCredit, reason);
      // The server's basket is the truth, and this tab's may be stale (another
      // tab changed the selection). Revalidating sends the stored selection
      // back with this same response, so the portal re-derives "is a payout
      // owed" from the data the server just refused on, not from its own copy.
      if (reason === "payout-required") revalidatePath("/", "layout");
    });
  }
  if (checkout.url) return { answer: ok({ navigate: checkout.url }) };

  // Nothing to pay: record intent (processing + its shipment + the lane's
  // planned effects, one statement), then start the lifecycle run.
  return { answer: await acceptFree(id, checkout.submission) };
}
