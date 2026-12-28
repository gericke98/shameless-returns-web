// POST /api/returns/collection-requests/confirmations/{confirmationId}/fence —
// the recovery for a lost answer to POST …/collection-requests/{id}/confirm
// (cm-plan G2-2): make "no attempt under this key" a stored fact. If no
// attempt was decided under the key, the key is fenced and a later confirm
// with it is 409 `fenced` — the attempt did not happen and never will. If one
// was decided (or is deciding now: the fence waits for it), the answer is that
// attempt, exactly as GET …/confirmations/{id} answers it. lib/gateway/fence.ts.
// docs/api/returns-gateway.md.
import { fenceKey, type FenceOutcome } from "@/lib/gateway/fence";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { FenceBody, invalidAnswer, jsonBody, KeyId } from "@/lib/server/gatewayAnswers";
import { systemTarget } from "@/lib/server/identity";

// A command: never cached, never prerendered.
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ confirmationId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const body = await jsonBody(req);
  if (!body.ok) return invalidAnswer("the body is not JSON");
  const parsed = FenceBody.safeParse(body.value);
  if (!parsed.success) return invalidAnswer(parsed.error);
  const { confirmationId } = await params;
  const id = KeyId.safeParse(confirmationId);
  if (!id.success) return invalidAnswer("confirmationId: must be a uuid");
  // The gateway's fence capability, minted HERE after the gateway secret (F1
  // rule 4, cm-plan G2 R2-2). `by` is attribution only, never authority.
  return answer(await fenceKey(systemTarget("gateway-fence"), "collection-confirmation", id.data, parsed.data.by));
}

function answer(out: FenceOutcome): Response {
  if (out.kind === "inconsistent") return gatewayError(500, "key-inconsistent");
  return gatewayJson(200, out.answer);
}
