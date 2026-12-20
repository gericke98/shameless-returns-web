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
import type { NewReturnMethod } from "@/lib/returnMethods";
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
   * The lane we book for them (CORREOS or AMPHORA), which the server resolves
   * from the order's address and hands the page at load. Never SELF: it was
   * withdrawn for new returns on 17 Dec 2026. The whole method is bound, so a
   * lane the server would not book is a difference to confirm.
   */
  readonly method: NewReturnMethod;
  readonly tender: "refund" | "credit";
  readonly returnLegCents: number;
  readonly outboundLegCents: number;
  /** The fee actually taken. */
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
  method: NewReturnMethod,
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
    method,
    tender: agreement.tender,
    returnLegCents: agreement.returnLegCents,
    outboundLegCents: agreement.outboundLegCents,
    feeCents: agreement.chargedFeeCents,
    payoutCents: agreement.owedCents,
    netCents: agreement.netCents,
    lines,
  };
}

/**
 * Any set of shown terms, whatever lane vocabulary it is written in: the
 * server's own (`ShownTerms`) or a browser's claim (lib/submitCommand.ts),
 * whose lane may still be the withdrawn SELF.
 */
export type TermsShape = Omit<ShownTerms, "method" | "lines"> & { readonly method: string; readonly lines: readonly ShownLine[] };

/** Whether every line names its own `productsorder` row once. */
export const uniqueLines = (lines: ReadonlyArray<Pick<ShownLine, "productsorderId">>) =>
  new Set(lines.map((l) => l.productsorderId)).size === lines.length;

const sameLine = (a: ShownLine, b: ShownLine) =>
  a.productsorderId === b.productsorderId &&
  a.action === b.action &&
  a.quantity === b.quantity &&
  a.replacementVariantGid === b.replacementVariantGid &&
  a.returnedCents === b.returnedCents &&
  a.replacementCents === b.replacementCents;

/**
 * Equal only when every amount and the whole selection agree: each field
 * compared as itself (never joined into text: a null replacement is not an
 * empty one), each line against the one with its `productsorder.id`, in any
 * order. Terms that name a line twice have no meaning and equal nothing.
 */
export function sameTerms(a: TermsShape, b: TermsShape): boolean {
  if (
    a.method !== b.method ||
    a.tender !== b.tender ||
    a.returnLegCents !== b.returnLegCents ||
    a.outboundLegCents !== b.outboundLegCents ||
    a.feeCents !== b.feeCents ||
    a.payoutCents !== b.payoutCents ||
    a.netCents !== b.netCents ||
    a.lines.length !== b.lines.length ||
    !uniqueLines(a.lines) ||
    !uniqueLines(b.lines)
  ) {
    return false;
  }
  const byId = new Map(b.lines.map((l) => [l.productsorderId, l]));
  return a.lines.every((l) => {
    const other = byId.get(l.productsorderId);
    return other !== undefined && sameLine(l, other);
  });
}
