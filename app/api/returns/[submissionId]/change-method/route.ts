// POST /api/returns/{submissionId}/change-method — change a self-shipped
// return to an Amphora collection (change-method C6, R3-8). The command's id
// is the caller's `idempotencyKey`: the domain (lib/methodChange/request.ts)
// decides under the return's locks and persists the answer — accepted or
// refused — with the immutable request in the same transaction, so a replay
// answers the stored command and a lost response is always findable
// (GET /api/returns/commands/{id}). docs/api/returns-gateway.md.
import { requestMethodChange, type RequestOutcome } from "@/lib/methodChange/request";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { ChangeMethodBody, invalidAnswer, jsonBody } from "@/lib/server/gatewayAnswers";
import { systemTarget } from "@/lib/server/identity";

// A command: never cached, never prerendered.
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ submissionId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const body = await jsonBody(req);
  if (!body.ok) return invalidAnswer("the body is not JSON");
  const parsed = ChangeMethodBody.safeParse(body.value);
  if (!parsed.success) return invalidAnswer(parsed.error);
  const { idempotencyKey, ...request } = parsed.data;
  const { submissionId } = await params;
  // The gateway's action, named by its id: who asked, and the credential for
  // the submission's order, minted HERE after the gateway secret (F1 rule 4).
  const actor = `gateway:${idempotencyKey}`;
  return answer(
    await requestMethodChange((orderId) => systemTarget(orderId, actor), {
      changeId: idempotencyKey,
      submissionId,
      request,
      requestedBy: actor,
    })
  );
}

function answer(out: RequestOutcome): Response {
  switch (out.kind) {
    case "answered": {
      const c = out.change;
      // Refused at request: the decision this POST made, stored and replayed
      // as such. Anything later (paid but refused, expired, failed) is the
      // command's state, polled at GET /api/returns/commands/{id}.
      if (c.state === "refused") return gatewayError(409, "refused", { refusal: c.refusal, commandId: c.id });
      return gatewayJson(202, {
        commandId: c.id,
        state: c.state,
        ...(c.payUrl ? { payUrl: c.payUrl, payExpiresAt: c.payExpiresAt } : {}),
      });
    }
    case "idempotency-conflict":
      return gatewayError(422, "idempotency-conflict", { commandId: out.changeId });
    case "fenced":
      // The key was fenced (POST …/commands/{id}/fence): this command did not happen and never will.
      return gatewayError(409, "fenced", { commandId: out.changeId });
    case "invalid":
      return invalidAnswer(out.detail);
    case "not-found":
      return gatewayError(404, "submission-not-found");
    case "unavailable":
      // The provider's own words stay in our logs, never in the answer.
      console.error(`[gateway] change-method unavailable: ${out.detail}`);
      return gatewayError(503, "unavailable");
  }
}
