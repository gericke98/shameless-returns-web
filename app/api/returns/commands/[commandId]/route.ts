// GET /api/returns/commands/{commandId} — a method-change command as its
// caller polls it (change-method C6, R3-8 item 4): the immutable request, its
// state, `terminal`, each owned effect's state, the refusal or failure, the
// pay link, its collection request, the ticket its ask wrote on and the date
// confirmed on it. Read-only. docs/api/returns-gateway.md.
import { readCommand, type CommandView } from "@/lib/methodChange/command";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";

// Every answer reads the database now; nothing is cached or prerendered.
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ commandId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const { commandId } = await params;
  const command = await readCommand(commandId);
  if (!command) return gatewayError(404, "command-not-found");
  return gatewayJson(200, body(command));
}

function body(c: CommandView) {
  return {
    commandId: c.id,
    submissionId: c.submissionId,
    request: c.request,
    state: c.state,
    terminal: c.terminal,
    refusal: c.refusal,
    failure: c.failure,
    error: c.error,
    settlement: c.settlement,
    amountCents: c.amountCents,
    payUrl: c.payUrl,
    payExpiresAt: c.payExpiresAt,
    collectionRequestId: c.collectionRequestId,
    askTicketId: c.askTicketId,
    confirmedDate: c.confirmedDate,
    completion: c.completion,
    effects: c.effects,
    effectUnknown: c.effectUnknown,
  };
}
