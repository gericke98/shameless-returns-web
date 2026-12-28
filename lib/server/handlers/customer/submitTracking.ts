import "server-only";
// The capture half of a self-booked return (F1 spec §4 `submitTracking`; F4-2
// §3, R3): the customer tells us who they shipped with and the tracking
// number, for the submission the portal NAMES (bound to the session's order by
// `submissionOf`). Wrapped by `customerAction` in actions/tracking.ts.
//
// The number becomes a `tracking_attempts` row (lib/selfTracking.ts), never an
// `orders.*` write: verified by the carrier → the attempt is `verified` with
// its Amphora approval effect, dispatched after the commit by the
// unplanned-effect executor; otherwise `submitted` for ops to confirm.
import { z } from "zod";
import { carrierById, checkTrackingNumber, type TrackingNumberProblem } from "@/lib/carriers";
import { checkTrackingUrl } from "@/lib/trackingUrl";
import { verifyWithCarrier } from "@/lib/carrierLookup";
import { ok, refuse, type HandlerResult } from "@/lib/actionResult";
import type { CustomerContext } from "@/lib/server/actions";
import { dashboardLinkForAlert, track17Configured } from "@/lib/server/serviceEnv";
import { submissionOf } from "@/lib/server/submissionScope";
import { submitTrackingAttempt } from "@/lib/selfTracking";
import { startEffectDispatch, wakeLifecycle } from "@/lib/lifecycle/run";
import { Budget } from "@/lib/budget";
import { registerAttempts } from "@/lib/track17Check";

/** One 17track register request after the commit; the cron retries anything left. */
const REGISTER_BUDGET_MS = 10_000;

// Transport bounds only, deliberately above the domain limits
// (MAX_TRACKING_NUMBER_LENGTH 64, MAX_TRACKING_URL_LENGTH 512): an over-long
// value is the domain's `too-long` / `invalid-url`, which the portal words.
export const submitTrackingInput = z.strictObject({
  expectedOrderId: z.string(),
  /** R3: the submission this tracking is for, as the order page rendered it. */
  submissionId: z.string().max(64),
  /** The portal option the customer picked (lib/carriers `id`, 17track R4-1) — not the Amphora code. */
  carrierOption: z.string().max(64),
  trackingNumber: z.string().max(1000),
  trackingUrl: z.string().max(4000).optional(),
});

export type TrackingRefusal =
  | "unknown-carrier"
  | "no-active-self-return"
  | TrackingNumberProblem
  | "missing-url"
  | "invalid-url"
  | "not-at-carrier"
  | "already-submitted"
  | "tracking-in-use";

export async function submitTrackingHandler(
  ctx: CustomerContext,
  input: Omit<z.infer<typeof submitTrackingInput>, "expectedOrderId">
): Promise<HandlerResult<{ pending: boolean }, TrackingRefusal>> {
  const id = ctx.orderId;
  const { carrierOption, trackingNumber, trackingUrl } = input;

  const carrier = carrierById(carrierOption);
  if (!carrier) return refuse("unknown-carrier");

  const order = await ctx.order.read();
  const submission = order ? await submissionOf(id, input.submissionId) : null;
  if (!order || !submission) return refuse("no-active-self-return");

  // The same check the portal runs as the customer types (lib/carriers):
  // never a coerced non-string, bounded, not the customer's own order number
  // (#311595, #313127 sent theirs and Amphora pinned it), and one this
  // carrier's link can be built from. Before anything is written.
  const checkedNumber = checkTrackingNumber(carrier, trackingNumber, order);
  if (!checkedNumber.ok) return refuse(checkedNumber.reason);
  const number = checkedNumber.number;

  // `carrier_url` is required by Amphora's approve and pinned with the
  // number, write-once. Built by us where we can, so a client cannot replace
  // it; given by the customer, and validated, where we cannot.
  let carrierUrl: string;
  if (checkedNumber.link !== null) {
    carrierUrl = checkedNumber.link;
  } else {
    const checked = checkTrackingUrl(trackingUrl);
    if (!checked.ok) return refuse(checked.reason);
    carrierUrl = checked.url;
  }

  // A number reaches Amphora (write-once) only once it is verified. Asked
  // BEFORE the write, so a number the carrier says it does not know writes
  // nothing and the customer can correct it. "unreadable" proves nothing
  // either way: it goes to ops like a carrier we cannot ask.
  const verdict = carrier.verify ? await verifyWithCarrier(carrier, number) : null;
  if (verdict === "unknown") return refuse("not-at-carrier");

  // 17track R4-2: an unreadable number of a carrier with a proven 17track key,
  // with the token configured, is the cron's for 72 h (no ops alert now);
  // anything else is today's path exactly.
  const autoCheck = carrier.verify === "track17" && verdict === "unreadable" && track17Configured();

  const dashboardLink = dashboardLinkForAlert();
  const outcome = await submitTrackingAttempt(submission, {
    carrier: carrier.code,
    carrierOption: carrier.id,
    number,
    autoCheck,
    carrierUrl,
    verifiedBy: verdict === "verified" ? `carrier:${carrier.verify}` : null,
    why:
      verdict === "verified"
        ? null
        : verdict === "unreadable"
          ? `${carrier.code} did not answer our check`
          : `${carrier.code} cannot be checked automatically`,
    orderNumber: order.orderNumber,
    email: order.email,
    dashboardLink,
  });
  if (outcome.kind === "refused") return refuse(outcome.reason);
  if (outcome.kind === "submitted") {
    // 17track R4-4: committed and the cron's — register the number now (one
    // request). A crash or a failure here leaves `registered_at` NULL and the
    // cron registers it; a refusal hands the attempt to ops with its alert.
    if (outcome.autoCheck) {
      try {
        await registerAttempts(
          [
            {
              orderId: id,
              submissionId: submission.id,
              attemptId: outcome.attemptId,
              orderNumber: order.orderNumber,
              email: order.email,
              carrier: carrier.code,
              number,
              carrierUrl,
              dashboardLink,
              carrierOption: carrier.id,
              registeredAt: null,
              autoUntil: null,
              lastVerdict: null,
            },
          ],
          () => id,
          Budget.of(REGISTER_BUDGET_MS)
        );
      } catch (error) {
        console.error(`[self-tracking] attempt ${outcome.attemptId}: 17track registration after commit failed; the cron owns it`, error);
      }
    }
    return ok({ pending: true });
  }

  // Committed: the approval is dispatched by its executor, and the SELF run
  // (waiting for deadlines) is woken to end. Either may fail here; lifecycle
  // recovery starts both from the rows (R7).
  try {
    await startEffectDispatch(id, outcome.approveEffectId);
    await wakeLifecycle(id, submission.id, outcome.attemptId);
  } catch (error) {
    console.error(`[self-tracking] ${submission.id}: dispatch after commit failed; recovery owns it`, error);
  }
  return ok({ pending: false });
}
