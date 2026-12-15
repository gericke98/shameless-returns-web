// What a replacement garment costs the customer, from the exact variants'
// own facts (lib/variantFacts.ts).
//
// Pure — no db, no env, no network — so it is unit-testable and safe to import
// from a client component.
//
// One line's price never depends on another line. The order-wide median that
// used to stand in for a line whose original variant was missing from the
// ACTIVE catalogue priced #313055's Orange Crewneck at the hoodie's discount
// (€37.01 instead of €26.60); it is gone, and so is pricing an unknown
// replacement as a free swap. A fact that is needed and missing is a typed
// refusal, never a guess.
import { isOfferedProduct } from "@/lib/replacementCatalogue";
import type { VariantFact } from "@/lib/variantFacts";

/** Why a line cannot be valued. Every value names the missing or wrong fact. */
export type UnpriceableReason =
  | "original-absent"
  | "original-no-price"
  | "replacement-absent"
  /** An exchange with no replacement chosen: a missing selection, not a malformed id. */
  | "replacement-unselected"
  | "replacement-not-offerable"
  | "replacement-no-price"
  | "ownership-mismatch"
  | "weight-absent"
  | "invalid-input"
  | "no-depth";

/** Which fact the reason is about. */
export type FactRole = "original" | "replacement" | "line";

export type LineFailure = {
  readonly reason: UnpriceableReason;
  readonly role: FactRole;
  /** The variant the reason is about (canonical GID, or the raw id); null for the line itself. */
  readonly variantId: string | null;
};

/**
 * Round to cents, in euros. The different-product rule rounds the unit price
 * once, here, exactly as it always has (rev 3 R2).
 */
export const round2 = (n: number) => Math.round(n * 100) / 100;

type Found = Extract<VariantFact, { kind: "found" }>;

/**
 * What the replacement for one line costs, as a whole-line amount in cents.
 *
 * - Same product (proven by the replacement's own `productGid` equalling the
 *   line's product): exactly the returned line total. No list price needed.
 * - Different product: its own current price × the line's own depth (paid
 *   unit ÷ the ORIGINAL variant's own current price), capped at 1, rounded
 *   to cents per unit, × quantity. The policy is unchanged (P-B is open).
 *
 * The replacement must exist and be offered (`isOfferedProduct`): a saved
 * replacement whose product left ACTIVE has to be chosen again.
 */
export function replacementCents(input: {
  lineProductGid: string;
  paidUnit: number;
  quantity: number;
  returnedCents: number;
  original: Found;
  replacementId: string | null;
  replacement: VariantFact | undefined;
}): { ok: true; cents: number } | { ok: false; failure: LineFailure } {
  const { replacement } = input;
  const fail = (reason: UnpriceableReason): { ok: false; failure: LineFailure } => ({
    ok: false,
    failure: {
      reason,
      role: "replacement",
      variantId: replacement && replacement.kind !== "invalid" ? replacement.variantGid : input.replacementId,
    },
  });

  if (input.replacementId === null) return fail("replacement-unselected");
  if (replacement?.kind === "invalid") return fail("invalid-input");
  if (!replacement || replacement.kind === "absent") return fail("replacement-absent");
  if (!isOfferedProduct({ productStatus: replacement.status })) return fail("replacement-not-offerable");

  if (replacement.productGid === input.lineProductGid) {
    return { ok: true, cents: input.returnedCents };
  }

  if (replacement.priceCents === null) return fail("replacement-no-price");
  if (input.original.priceCents === null) {
    return {
      ok: false,
      failure: { reason: "original-no-price", role: "original", variantId: input.original.variantGid },
    };
  }
  // An undefined depth is refused, never made free (rev 3 R2).
  if (input.original.priceCents === 0 || input.paidUnit === 0) {
    return { ok: false, failure: { reason: "no-depth", role: "line", variantId: null } };
  }
  const depth = Math.min(1, input.paidUnit / (input.original.priceCents / 100));
  const unit = round2((replacement.priceCents / 100) * depth);
  return { ok: true, cents: Math.round(unit * 100) * input.quantity };
}
