// GET /api/returns/collection-requests/confirmations/{confirmationId} — one
// confirm attempt, by its id (the `idempotencyKey` it was POSTed with) only
// (cm-plan G2-1): its outcome, the closed fields it was decided on, and
// `bySha256` (never `by`). The row is immutable and never deleted, so it stays
// readable after its request is invalidated or its parcel re-issued.
// Read-only. docs/api/returns-gateway.md.
import { readConfirmation } from "@/lib/collection/confirm";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";

// Every answer reads the database now; nothing is cached or prerendered.
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ confirmationId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const { confirmationId } = await params;
  const attempt = await readConfirmation(confirmationId);
  if (!attempt) return gatewayError(404, "confirmation-not-found");
  return gatewayJson(200, attempt.view);
}
