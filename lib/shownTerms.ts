// The terms the customer was SHOWN when they pressed submit (rev 3 R5, rev 3.1
// #3). Pure, so the wizard builds them from its agreement and the server
// builds the same shape from its own.
//
// What the browser sends can only BLOCK: the server compares it with its own
// valuation and refuses `terms-changed` on any difference. The money that is
// persisted and charged is always the server's.
//
// The selection is part of the terms: a second tab that swaps Orange M for
// Orange L at the same price changes no amount, but it changes what the
// customer is agreeing to receive, so it must be confirmed again.
import type { Agreement } from "@/lib/agreement";
import type { ReturnMethod } from "@/lib/returnMethods";
import { variantGid } from "@/lib/shopifyIds";

export type ShownLine = {
  /** `productsorder.id`: the line's stable identity. */
  readonly productsorderId: number;
  readonly action: string;
  readonly quantity: number;
  /** Canonical replacement GID for an exchange; null otherwise. */
  readonly replacementVariantGid: string | null;
  readonly returnedCents: number;
  readonly replacementCents: number;
};

export type ShownTerms = {
  /**
   * The return method as the customer sees and chooses it: whether they book
   * the courier themselves. Which carrier we book for them (Correos or
   * Amphora) is the server's decision from the address and is never shown as
   * a choice, so it is not part of what they agree to.
   */
  readonly selfBooked: boolean;
  readonly tender: "refund" | "credit";
  readonly returnLegCents: number;
  readonly outboundLegCents: number;
  /** The fee actually taken (a self-booked return pays the outbound leg only). */
  readonly feeCents: number;
  /** What comes back, in tender cents. */
  readonly payoutCents: number;
  /** returned − replacement − fee: positive, we owe; negative, they pay. */
  readonly netCents: number;
  readonly lines: ShownLine[];
};

/**
 * The terms of `agreement` for the selection it was built from. `replacementOf`
 * is each line's chosen replacement as the selection holds it (any id shape).
 * Lines come out in `productsorderId` order, so two sides that hold the same
 * selection build equal terms whatever order they read it in.
 */
export function shownTermsOf(
  agreement: Agreement,
  method: ReturnMethod,
  replacementOf: (productsorderId: number) => string | null | undefined
): ShownTerms {
  const lines = agreement.lines
    .map((line) => ({
      productsorderId: line.id,
      action: line.action,
      quantity: line.quantity,
      replacementVariantGid: line.action === "CAMBIO" ? variantGid(replacementOf(line.id)) : null,
      returnedCents: line.returnedCents,
      replacementCents: line.replacementCents,
    }))
    .sort((a, b) => a.productsorderId - b.productsorderId);
  return {
    selfBooked: method === "SELF",
    tender: agreement.tender,
    returnLegCents: agreement.returnLegCents,
    outboundLegCents: agreement.outboundLegCents,
    feeCents: agreement.chargedFeeCents,
    payoutCents: agreement.owedCents,
    netCents: agreement.netCents,
    lines,
  };
}

/** Field by field, in a fixed order: equal only when every amount and the whole selection agree. */
export function sameTerms(a: ShownTerms, b: ShownTerms): boolean {
  const scalar = (t: ShownTerms) =>
    [t.selfBooked, t.tender, t.returnLegCents, t.outboundLegCents, t.feeCents, t.payoutCents, t.netCents].join("|");
  const line = (l: ShownLine) =>
    [l.productsorderId, l.action, l.quantity, l.replacementVariantGid ?? "", l.returnedCents, l.replacementCents].join("|");
  if (scalar(a) !== scalar(b) || a.lines.length !== b.lines.length) return false;
  const sorted = (t: ShownTerms) => [...t.lines].sort((x, y) => x.productsorderId - y.productsorderId).map(line);
  const [la, lb] = [sorted(a), sorted(b)];
  return la.every((v, i) => v === lb[i]);
}
