// GET /api/returns/{submissionId}/change-method/preview?method=AMPHORA&pickupDate=YYYY-MM-DD
// — what changing this self-shipped return to an Amphora collection would
// cost and whether it may (change-method C6, R3-8 item 2). Read-only: the
// same snapshot and eligibility expression the POST decides with, outside its
// locks, writing nothing. docs/api/returns-gateway.md.
import { previewMethodChange, type PreviewOutcome } from "@/lib/methodChange/request";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { invalidAnswer, PreviewQuery, queryOf } from "@/lib/server/gatewayAnswers";

// Every answer reads the database and Amphora now; nothing is cached or prerendered.
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ submissionId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const query = queryOf(req);
  if (!query) return invalidAnswer("a query parameter is repeated");
  const parsed = PreviewQuery.safeParse(query);
  if (!parsed.success) return invalidAnswer(parsed.error);
  const { submissionId } = await params;
  return answer(await previewMethodChange(submissionId, parsed.data));
}

function answer(out: PreviewOutcome): Response {
  switch (out.kind) {
    case "preview":
      return gatewayJson(200, {
        eligible: out.eligible,
        ...(out.refusal ? { refusal: out.refusal } : {}),
        oldChargedFeeCents: out.oldChargedFeeCents,
        newChargedFeeCents: out.newChargedFeeCents,
        settlement: out.settlement,
        amountCents: out.amountCents,
        agreementVersion: out.agreementVersion,
        currency: out.currency,
      });
    case "invalid":
      return invalidAnswer(out.detail);
    case "not-found":
      return gatewayError(404, "submission-not-found");
    case "unavailable":
      // The provider's own words stay in our logs, never in the answer.
      console.error(`[gateway] preview unavailable: ${out.detail}`);
      return gatewayError(503, "unavailable");
  }
}
