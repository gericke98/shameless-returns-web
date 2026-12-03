// For tests that mock the proposal (lib/server/checkoutSettlement.ts
// `proposeAgreement`): the submission row as proposeSubmission would store it,
// which the Checkout create now reads back (lib/server/payments.ts
// `checkoutFor`, F4-2 R5/Q2 — parameters only from the stored agreement).
import type { Agreement } from "@/lib/agreement";

export type StoredProposal = { row: Record<string, unknown> | null };

export function storedRowOf(id: string, orderId: string, input: { returnMethod: string; agreement: Agreement }) {
  const { lines: _lines, ...amounts } = input.agreement;
  return {
    id,
    orderId,
    state: "awaiting_payment",
    returnMethod: input.returnMethod,
    ...amounts,
    stripeSessionExpiresAt: amounts.stripeChargeCents > 0 ? new Date(Date.now() + 23 * 3600_000) : null,
  };
}
