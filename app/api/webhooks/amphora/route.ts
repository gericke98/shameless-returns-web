import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { getOrderByIdFresh } from "@/db/queries";
import { describeError } from "@/lib/describeError";
import { getAmphoraReturnsByIds } from "@/lib/server/amphora";
import { registrationOfAmphoraReturn } from "@/lib/server/amphoraReturnOf";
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

/**
 * H3: an id no shipment stores. The webhook body carries no `external_id`, so
 * the record is read by id: a null `external_id` is Amphora's own Shopify-
 * channel record (only our POST sets it) — logged, null returned, no alert.
 * Anything else — ours but unstored, absent, or a failed read — is the reason
 * to alert: an unknown id is never dropped silently.
 */
async function unstoredReturn(returnId: string): Promise<string | null> {
  if (returnId === "") return "the payload carries no return id";
  let record: { external_id: string | null } | undefined;
  try {
    record = (await getAmphoraReturnsByIds([returnId])).find((r) => r.id === returnId);
  } catch (error) {
    return `no return shipment stores this id, and reading it from Amphora failed: ${describeError(error)}`;
  }
  if (!record) return "no return shipment stores this id, and Amphora has no return with it";
  if (record.external_id === null || record.external_id === undefined || record.external_id.trim() === "") {
    console.log(`[amphora-webhook] return ${returnId} is Amphora's own channel record (no external_id) — ignoring`);
    return null;
  }
  return `no return shipment stores this id, but Amphora's record carries our external_id ${record.external_id}`;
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
  // No prefix parsing, no order-name fallback. Anything else is an orphan,
  // and always a 200 — a non-200 would have Amphora retry it forever.
  const returnId = typeof payload.id === "string" ? payload.id.trim() : "";
  // F4-4a (Codex F10): the PARCEL that stores the id, whatever its number of
  // member submissions — a shared legacy parcel is ours, never an orphan.
  const parcel = await registrationOfAmphoraReturn(returnId);
  const order = parcel ? await getOrderByIdFresh(parcel.orderId) : null;

  if (!parcel || !order) {
    const why = parcel
      ? `its parcel ${parcel.registrationId} names order ${parcel.orderId}, which is not in orders`
      : await unstoredReturn(returnId);
    if (why === null) return NextResponse.json({ message: "ignored" });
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
      ].join("\n"),
    });
    return NextResponse.json({ message: "ignored" });
  }

  // Authorized above by the shared X-Secret (F1 spec §11, G1).
  const outcome = await applyReturnStatus(verifiedByAmphoraSecret(order), order as any, payload);
  // Nothing was written (the parcel's membership changed under the write):
  // non-2xx, so Amphora redelivers and the redelivery writes with the new set.
  if (outcome.refused) return NextResponse.json({ message: "retry", refused: outcome.refused }, { status: 503 });
  return NextResponse.json({ message: outcome.changed ? "ok" : "no-op" });
}
