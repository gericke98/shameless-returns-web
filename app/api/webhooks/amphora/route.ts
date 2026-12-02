import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { getOrderByIdFresh } from "@/db/queries";
import { shipmentOfAmphoraReturn } from "@/lib/server/amphoraReturnOf";
import { applyReturnStatus } from "@/lib/server/amphoraStatusSync";
import { verifiedByAmphoraSecret } from "@/lib/server/identity";
import { enqueueOpsAlert } from "@/lib/server/opsAlertOutbox";
import { amphoraWebhookEnv, ServiceNotConfigured } from "@/lib/server/serviceEnv";
import type { AmphoraWebhookReturn } from "@/lib/amphoraWebhook";

/**
 * Amphora return-status webhooks.
 *
 * Amphora assigns the carrier after the request that created the return has
 * ended, so without a status channel the promise made in the collection email
 * ("we will email you the tracking details as soon as the collection is
 * scheduled") can never be kept.
 *
 * NOTE: as of 2026-07-30 Amphora has NOT registered this endpoint, so it has
 * never fired. `app/api/cron/amphora-sync` polls for the same transitions and
 * shares the apply-step in `actions/amphoraStatusSync.ts` — that is what
 * actually keeps the promise today. Keep both: whichever notices first wins,
 * and the second is a no-op.
 *
 * PUBLIC and not cookie-authenticated: `middleware.ts` matches only /dashboard
 * and /login. The shared `X-Secret` is the ONLY thing in front of this
 * endpoint, so it is checked before any parsing or database access.
 */
/**
 * The shared `X-Secret`, checked before any parsing or database access.
 * `not-configured` (this environment holds no secret) is a deployment fault,
 * not a bad caller: the endpoint stays CLOSED, and says why (503, logged), so
 * it is never mistaken for Amphora sending the wrong secret (401).
 */
function authorize(req: Request): "ok" | "invalid" | ServiceNotConfigured {
  let expected: string;
  try {
    expected = amphoraWebhookEnv().secret;
  } catch (error) {
    if (error instanceof ServiceNotConfigured) return error;
    throw error;
  }

  const got = req.headers.get("x-secret");
  if (!got) return "invalid";

  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on a length mismatch, so the lengths are compared
  // first; the comparison stays constant-time for equal-length inputs.
  if (a.length !== b.length) return "invalid";
  return timingSafeEqual(a, b) ? "ok" : "invalid";
}

export async function POST(req: Request) {
  const auth = authorize(req);
  if (auth instanceof ServiceNotConfigured) {
    console.error(`[amphora-webhook] refusing every request: ${auth.message}`);
    return NextResponse.json({ error: "Webhook not configured" }, { status: 503 });
  }
  if (auth !== "ok") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { fulfillment_return?: AmphoraWebhookReturn };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const payload = body?.fulfillment_return;
  if (!payload) {
    return NextResponse.json(
      { error: "Missing fulfillment_return" },
      { status: 400 }
    );
  }

  // Gap b: the return is ours only if a shipment STORED its id (the id
  // Amphora answered our create with — `RET …` or `SHP …`, never derived).
  // No prefix parsing, no order-name fallback. Anything else is an orphan:
  // logged and alerted (once per return id), and a 200 — a non-200 would
  // have Amphora retry an unmatchable event forever.
  const returnId = typeof payload.id === "string" ? payload.id.trim() : "";
  const shipment = await shipmentOfAmphoraReturn(returnId);
  const order = shipment ? await getOrderByIdFresh(shipment.orderId) : null;

  if (!shipment || !order) {
    const why = shipment
      ? `its shipment (submission ${shipment.submissionId}) names order ${shipment.orderId}, which is not in orders`
      : `no return shipment stores this return id`;
    console.warn(`[amphora-webhook] orphan return ${returnId || "(no id)"}: ${why}`);
    await enqueueOpsAlert({
      dedupeKey: `amphora-webhook-orphan:${returnId || "(no id)"}`,
      subject: `[returns] AMPHORA WEBHOOK FOR AN UNKNOWN RETURN — ${returnId || "(no id)"}`,
      body: [
        `Amphora sent a status for a return we cannot place. Nothing was changed.`,
        ``,
        `Return id:  ${returnId || "(none in the payload)"}`,
        `Name:       ${payload.name ?? "(none)"}`,
        `Status:     ${payload.internal_status ?? "(none)"}`,
        `Why:        ${why}`,
        ``,
        `If it is one of ours (a return created before the lifecycle, or by hand), record`,
        `its id on the submission's shipment (scripts/backfill-amphora-return-ids.ts).`,
        `A return from Amphora's own Shopify channel is not ours: nothing to do.`,
      ].join("\n"),
    });
    return NextResponse.json({ message: "ignored" });
  }

  // Authorized above by the shared X-Secret (F1 spec §11, G1).
  const outcome = await applyReturnStatus(verifiedByAmphoraSecret(order), order as any, payload);
  return NextResponse.json({ message: outcome.changed ? "ok" : "no-op" });
}
