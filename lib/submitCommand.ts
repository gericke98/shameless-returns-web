// F4 cutover D12-A (plan 2026-12-16 Rev 3; drizzle/0030): the portal's submit
// command as it was ACCEPTED — its id, the customer's original request in
// canonical form, and the email language negotiated with it. All three are
// stored by the one guarded proposal insert (lib/server/submissionScope.ts
// `proposeSubmission`) and never change.
//
// A repeat of the command id is judged by the stored request alone
// (`sameSubmitRequest`): the same request is answered from what the first one
// stored; a different one is `command-reused`. Never by routing, fees, the
// language or the return window recomputed at replay time.
//
// NOT "use server". Pure.
import { z } from "zod";
import type { EmailLocale } from "@/lib/i18n";

/** The customer's original request, canonical: a fixed version and field set, nothing derived. */
const SubmitRequest = z.strictObject({
  v: z.literal(1),
  /** The lane the customer CLAIMED (the server resolves the real one, once, at first acceptance). */
  method: z.enum(["CORREOS", "AMPHORA", "SELF"]),
  /** The payout chosen, or null when no payout step was shown. */
  payout: z.enum(["refund", "credit"]).nullable(),
});
export type SubmitRequest = z.infer<typeof SubmitRequest>;

export type SubmitCommand = {
  readonly id: string;
  readonly request: SubmitRequest;
  /** D11-A: the language this agreement's emails and Checkout lines are written in. */
  readonly emailLocale: EmailLocale;
};

/** The canonical form of what the browser sent (key order fixed, so the stored JSON is one text). */
export function submitRequest(input: { method: SubmitRequest["method"]; payout: SubmitRequest["payout"] }): SubmitRequest {
  return { v: 1, method: input.method, payout: input.payout };
}

/** A stored `command_payload`. Throws on anything else: drizzle/0030 stores only this shape. */
export function storedSubmitRequest(value: unknown, owner: string): SubmitRequest {
  const parsed = SubmitRequest.safeParse(typeof value === "string" ? JSON.parse(value) : value);
  if (!parsed.success) throw new Error(`${owner}: stored submit request is not a v1 request (${JSON.stringify(value)})`);
  return parsed.data;
}

/** Whether a repeat asks for exactly what the stored command asked for. */
export function sameSubmitRequest(stored: SubmitRequest, repeat: SubmitRequest): boolean {
  return stored.v === repeat.v && stored.method === repeat.method && stored.payout === repeat.payout;
}
