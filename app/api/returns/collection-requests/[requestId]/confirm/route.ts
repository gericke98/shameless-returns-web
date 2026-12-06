// POST /api/returns/collection-requests/{requestId}/confirm — record the
// collection date Amphora confirmed on a collection request's ticket (cm-plan
// N1 R2-5): a normal AMPHORA-lane parcel's request or a method change's alike.
// The SAME function the operator CLI runs (scripts/collection.ts confirm →
// lib/collection/confirm.ts): it READS Amphora first — the ticket must be on
// the request's frozen Amphora order and the message Amphora's own — then
// writes the date and releases the parcel's one "booked for <date>" email, in
// one transaction. Each attempt is its own idempotent row keyed by
// `idempotencyKey`: a replay answers it, another request under it is 422.
// docs/api/returns-gateway.md.
import { confirmCollection, type ConfirmOutcome } from "@/lib/collection/confirm";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { ConfirmBody, invalidAnswer, jsonBody } from "@/lib/server/gatewayAnswers";
import { systemTarget } from "@/lib/server/identity";

// A command: never cached, never prerendered.
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ requestId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const body = await jsonBody(req);
  if (!body.ok) return invalidAnswer("the body is not JSON");
  const parsed = ConfirmBody.safeParse(body.value);
  if (!parsed.success) return invalidAnswer(parsed.error);
  const { idempotencyKey, amphoraTicketId, ...rest } = parsed.data;
  const { requestId } = await params;
  // The credential for the request's order, minted HERE after the gateway
  // secret, named by the gateway's action (F1 rule 4).
  const actor = `gateway:${idempotencyKey}`;
  return answer(
    await confirmCollection((orderId) => systemTarget(orderId, actor), {
      confirmationId: idempotencyKey,
      requestId,
      request: { ...rest, ticketId: amphoraTicketId },
    })
  );
}

function answer(out: ConfirmOutcome): Response {
  switch (out.kind) {
    case "answered":
      if (out.state === "refused") return gatewayError(409, "refused", { refusal: out.refusal, confirmationId: out.confirmationId, requestId: out.requestId });
      return gatewayJson(200, { confirmationId: out.confirmationId, requestId: out.requestId, state: out.state });
    case "idempotency-conflict":
      return gatewayError(422, "idempotency-conflict", { confirmationId: out.confirmationId });
    case "fenced":
      // The key was fenced (POST …/confirmations/{id}/fence): this attempt did not happen and never will.
      return gatewayError(409, "fenced", { confirmationId: out.confirmationId });
    case "invalid":
      return invalidAnswer(out.detail);
    case "not-found":
      return gatewayError(404, "collection-request-not-found");
    case "unavailable":
      // The provider's own words stay in our logs, never in the answer.
      console.error(`[gateway] confirm unavailable: ${out.detail}`);
      return gatewayError(503, "unavailable");
  }
}
