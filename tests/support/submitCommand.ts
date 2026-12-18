import type { SubmitCommand } from "@/lib/submitCommand";
import { SOME_SHOWN_TERMS } from "./proposal";

/**
 * A portal submit command as the handler builds it (lib/submitCommand.ts):
 * a fresh id, a canonical request (no legacy lane claim, the payout, the terms
 * on screen) and the language negotiated with it.
 */
export function aCommand(over: Partial<SubmitCommand> = {}): SubmitCommand {
  return {
    id: crypto.randomUUID(),
    request: { v: 1, method: null, payout: "refund", shownTerms: SOME_SHOWN_TERMS },
    emailLocale: "es",
    ...over,
  };
}
