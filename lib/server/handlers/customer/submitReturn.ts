import "server-only";
// The portal's submit (F1 spec §4 `submitReturn`). Wrapped by `customerAction`
// in actions/return.ts, so `ctx.orderId` is the session's order and the client
// sends only its choices: the payout, and the lane it claims. Never the email,
// never an amount, never the order's own data.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getOrderById, getOrderDeliveries } from "@/db/queries";
import { returnWindow } from "@/lib/returnWindow";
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
import { acceptFreeSubmission, commandSubmission, loadSubmission } from "@/lib/server/submissionScope";
import { checkoutFor } from "@/lib/server/payments";
import { sameSubmitRequest, submitRequest, type SubmitRequest } from "@/lib/submitCommand";
import { isAwaitingPayment, isSubmittedCommand } from "@/lib/submissionStates";
import type { VerifiedSubmission } from "@/lib/server/identity";
import { agreementEmailLocale, persistOrderLocale } from "@/lib/server/returnSubmission";
import { startLifecycle } from "@/lib/lifecycle/run";
import { describeErrorWithStack } from "@/lib/describeError";

export const submitReturnInput = z.strictObject({
  expectedOrderId: z.string(),
  /** Null when no payout step was shown (nothing comes back to the customer). */
  payout: z.enum(["refund", "credit"]).nullable(),
  /** A claim: the server resolves the real lane (`decideMethod`). */
  method: z.enum(["CORREOS", "AMPHORA", "SELF"]),
  /**
   * F4-2 R5: the wizard's submit command, minted once per selection on the
   * summary step. A repeat with the same id answers from what the first one
   * stored — never a second intent, never a second checkout.
   */
  commandId: z.string().uuid(),
});

/** `outside-window` / `no-delivery-date`: the return window (lib/returnWindow.ts)
 *  is checked again here, because a customer with an earlier return keeps
 *  portal access after the window closes and must not start a new one. A
 *  replayed command is answered from what it stored, before the window
 *  (plan 2026-12-16 M10). */
export type SubmitReturnRefusal =
  | ProposalRefusal
  /** R5: this command id was used for different terms. */
  | "command-reused"
  /** Q2: this command's submission was cancelled, abandoned or superseded: the wizard mints a new one. */
  | "command-spent"
  | "outside-window"
  | "no-delivery-date";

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
): Promise<HandlerResult<{ navigate: string }, SubmitReturnRefusal>> {
  const id = ctx.orderId;
  const isCredit = input.payout === null ? null : input.payout === "credit";
  // D12-A: the customer's request, canonical — what a replay is judged by.
  const request = submitRequest(input);

  // R5: the FIRST step, before any selection check or checkout settlement —
  // a repeated command is answered from what it stored (plan 2026-12-16 M10:
  // before the window, so an agreement made inside it keeps its answer).
  const replayed = await commandSubmission(id, input.commandId);
  if (replayed) return replayCommand(id, replayed, request);

  // The window, before anything is written, booked or charged. A failed
  // Shopify read throws: the customer is told to try again, never refused.
  const window = returnWindow(await getOrderDeliveries(id), new Date());
  if (window.kind === "closed") return refuse("outside-window");
  if (window.kind === "no-delivery-date") return refuse("no-delivery-date");

  // D11-A: the agreement's email language, negotiated ONCE, here, and saved
  // with the proposal by createStripeUrl (the submission's `email_locale`):
  // the webhook, the lifecycle's emails and the Checkout lines read it there.
  // The order keeps it only as its default (persistOrderLocale).
  const emailLocale = await agreementEmailLocale();
  await persistOrderLocale(id, emailLocale);

  // The lane is decided server-side and saved ON THE SUBMISSION by
  // createStripeUrl (its `return_method`): the webhook and the lifecycle read
  // it from there, so nothing has to survive the Stripe redirect on the order.
  const method = await decideMethod(id, input.method);

  // Whether the customer owes anything is decided server-side, inside
  // createStripeUrl, which also saves the agreement as a submission. A null
  // URL means nothing to pay; the submission is then accepted right here.
  const checkout = await createStripeUrl(id, isCredit, method, { id: input.commandId, request, emailLocale });
  if (!checkout.ok) {
    // A concurrent duplicate of THIS command won the insert (UNIQUE
    // (order_id, command_id)): answer as its replay, from what IT stored —
    // its request, its terms, its language.
    if (checkout.reason === "submission-in-progress") {
      const winner = await commandSubmission(id, input.commandId);
      if (winner) return replayCommand(id, winner, request);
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

  // Nothing to pay: record intent (processing + its shipment + the lane's
  // planned effects, one statement), then start the lifecycle run.
  return acceptFree(id, checkout.submission);
}
