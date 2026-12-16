import type { SubmitCommand } from "@/lib/submitCommand";

/**
 * A portal submit command as the handler builds it (lib/submitCommand.ts):
 * a fresh id, a canonical request and the language negotiated with it.
 */
export function aCommand(over: Partial<SubmitCommand> = {}): SubmitCommand {
  return { id: crypto.randomUUID(), request: { v: 1, method: "CORREOS", payout: "refund" }, emailLocale: "es", ...over };
}
