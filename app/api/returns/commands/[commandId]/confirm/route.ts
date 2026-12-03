// POST /api/returns/commands/{commandId}/confirm — record the collection date
// Amphora confirmed on the command's ticket (change-method R3-3, R3-8 item 6).
// The SAME function the operator CLI runs (scripts/method-change.ts confirm →
// lib/methodChange/confirm.ts): it READS Amphora first — the ticket must be on
// the command's frozen Amphora order and the message Amphora's own — then
// writes the date and the customer's "booked" email in one transaction. Each
// attempt is its own idempotent row keyed by `idempotencyKey`: a replay
// answers it, another request under it is 422. docs/api/returns-gateway.md.
import { confirmMethodChange, type ConfirmOutcome } from "@/lib/methodChange/confirm";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { ConfirmBody, invalidAnswer, jsonBody } from "@/lib/server/gatewayAnswers";
import { systemTarget } from "@/lib/server/identity";

// A command: never cached, never prerendered.
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ commandId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const body = await jsonBody(req);
  if (!body.ok) return invalidAnswer("the body is not JSON");
  const parsed = ConfirmBody.safeParse(body.value);
  if (!parsed.success) return invalidAnswer(parsed.error);
  const { idempotencyKey, amphoraTicketId, ...rest } = parsed.data;
  const { commandId } = await params;
  // The credential for the command's order, minted HERE after the gateway
  // secret, named by the gateway's action (F1 rule 4).
  const actor = `gateway:${idempotencyKey}`;
  return answer(
    await confirmMethodChange((orderId) => systemTarget(orderId, actor), {
      confirmationId: idempotencyKey,
      changeId: commandId,
      request: { ...rest, ticketId: amphoraTicketId },
    })
  );
}

function answer(out: ConfirmOutcome): Response {
  switch (out.kind) {
    case "answered":
      if (out.state === "refused") return gatewayError(409, "refused", { refusal: out.refusal, confirmationId: out.confirmationId, commandId: out.changeId });
      return gatewayJson(200, { confirmationId: out.confirmationId, commandId: out.changeId, state: out.state });
    case "idempotency-conflict":
      return gatewayError(422, "idempotency-conflict", { confirmationId: out.confirmationId });
    case "invalid":
      return invalidAnswer(out.detail);
    case "not-found":
      return gatewayError(404, "command-not-found");
    case "unavailable":
      // The provider's own words stay in our logs, never in the answer.
      console.error(`[gateway] confirm unavailable: ${out.detail}`);
      return gatewayError(503, "unavailable");
  }
}
