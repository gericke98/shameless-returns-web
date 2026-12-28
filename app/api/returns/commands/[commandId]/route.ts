// GET /api/returns/commands/{commandId} — a method-change command as its
// caller polls it (change-method C6, R3-8 item 4): the immutable request, its
// state, `terminal`, each owned effect's state, the refusal or failure, the
// pay link, its collection request, the ticket its ask wrote on and the date
// confirmed on it. Read-only. docs/api/returns-gateway.md.
import { readCommand } from "@/lib/methodChange/command";
import { gatewayError, gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { commandBody } from "@/lib/server/gatewayReturns";

// Every answer reads the database now; nothing is cached or prerendered.
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ commandId: string }> }) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const { commandId } = await params;
  const command = await readCommand(commandId);
  if (!command) return gatewayError(404, "command-not-found");
  return gatewayJson(200, commandBody(command));
}
