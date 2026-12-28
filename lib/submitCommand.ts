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
import { sameTerms, uniqueLines } from "@/lib/shownTerms";

const cents = z.number().int();
const methodClaim = z.enum(["CORREOS", "AMPHORA", "SELF"]);

/**
 * What the customer was shown when they pressed submit (lib/shownTerms.ts), as
 * the browser sends it. The lane is the wider claim enum so a tab from before
 * SELF was withdrawn (17 Dec 2026) gets `admitLaneClaims`' clear refusal, not
 * `invalid-input`.
 */
export const shownTermsClaim = z.strictObject({
  method: methodClaim,
  tender: z.enum(["refund", "credit"]),
  returnLegCents: cents,
  outboundLegCents: cents,
  feeCents: cents,
  payoutCents: cents,
  netCents: cents,
  lines: z.array(
    z.strictObject({
      productsorderId: z.number().int(),
      action: z.string(),
      quantity: z.number().int(),
      replacementVariantGid: z.string().nullable(),
      returnedCents: cents,
      replacementCents: cents,
    })
  )
    // A line is its productsorder row: naming one twice is not a request.
    .refine(uniqueLines, "a line is named twice"),
});
export type ShownTermsClaim = z.infer<typeof shownTermsClaim>;

/**
 * The customer's original request, canonical: a fixed version and field set,
 * nothing derived (plan 2026-12-16 Rev 6 R6-3). The legacy lane claim is
 * stored EXPLICITLY (`null` when the browser sent none), and the terms on
 * screen are part of the request: the same command id with different shown
 * terms is a different request.
 */
const SubmitRequest = z.strictObject({
  v: z.literal(1),
  /** The lane a tab from before 17 Dec 2026 CLAIMED; null when none was sent (the address decides). */
  method: methodClaim.nullable(),
  /** The payout chosen, or null when no payout step was shown. */
  payout: z.enum(["refund", "credit"]).nullable(),
  /** The terms on screen when the customer pressed submit. */
  shownTerms: shownTermsClaim,
});
export type SubmitRequest = z.infer<typeof SubmitRequest>;

export type SubmitCommand = {
  readonly id: string;
  readonly request: SubmitRequest;
  /** D11-A: the language this agreement's emails and Checkout lines are written in. */
  readonly emailLocale: EmailLocale;
};

/** The canonical form of what the browser sent (key order fixed, so the stored JSON is one text). */
export function submitRequest(input: {
  method?: z.infer<typeof methodClaim>;
  payout: SubmitRequest["payout"];
  shownTerms: ShownTermsClaim;
}): SubmitRequest {
  return { v: 1, method: input.method ?? null, payout: input.payout, shownTerms: input.shownTerms };
}

/** A stored `command_payload`. Throws on anything else: drizzle/0030 stores only this shape. */
export function storedSubmitRequest(value: unknown, owner: string): SubmitRequest {
  const parsed = SubmitRequest.safeParse(typeof value === "string" ? JSON.parse(value) : value);
  if (!parsed.success) throw new Error(`${owner}: stored submit request is not a v1 request (${JSON.stringify(value)})`);
  return parsed.data;
}

/** Whether a repeat asks for exactly what the stored command asked for: the claim, the payout and every shown term. */
export function sameSubmitRequest(stored: SubmitRequest, repeat: SubmitRequest): boolean {
  return (
    stored.v === repeat.v &&
    stored.method === repeat.method &&
    stored.payout === repeat.payout &&
    sameTerms(stored.shownTerms, repeat.shownTerms)
  );
}

/** The command one tab holds: its id AND the request it was minted for, never one without the other. */
const TabCommand = z.strictObject({ id: z.string().uuid(), request: SubmitRequest });
export type TabCommand = z.infer<typeof TabCommand>;

/** What a tab stored (sessionStorage), or null when it is not a command with its request. */
export function storedTabCommand(text: string | null): TabCommand | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = TabCommand.safeParse(value);
  return parsed.success ? parsed.data : null;
}
