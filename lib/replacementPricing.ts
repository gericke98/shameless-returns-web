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
//
// P-B = A, Q1 = A (Santi, 15 Dec 2026; plan rev 4 W2, rev 4.2): a different
// product carries the customer's OWN discount, measured against today's full
// price of the original, and never stacks it on a sale the replacement has
// today. Exact integer arithmetic (lib/exactMoney.ts), no float.
import { isOfferedProduct } from "@/lib/replacementCatalogue";
import { roundHalfUp, toCents, type CentsFraction } from "@/lib/exactMoney";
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
  | "no-depth"
  /** A different-product valuation needs a compare-at price Shopify gave in a form we cannot read. */
  | "compare-at-unreadable";

/** Which fact the reason is about: a variant, the line itself, or the basket's total (rev 4.5 F2). */
export type FactRole = "original" | "replacement" | "line" | "basket";

export type LineFailure = {
  readonly reason: UnpriceableReason;
  readonly role: FactRole;
  /** The variant the reason is about (canonical GID, or the raw id); null for the line itself. */
  readonly variantId: string | null;
};

type Found = Extract<VariantFact, { kind: "found" }>;

/**
 * A variant's full price today (plan rev 4.2 Q1): the larger of its selling
 * price and its compare-at price. Null when either is needed and unreadable:
 * `price` null → no list; `compareAt` unreadable → no list. A compare-at at
 * or below the price is the same as none.
 */
function listCents(v: Found): number | null {
  if (v.priceCents === null || v.compareAt.kind === "unreadable") return null;
  return v.compareAt.kind === "cents" ? Math.max(v.priceCents, v.compareAt.cents) : v.priceCents;
}

/**
 * What the replacement for one line costs, as a whole-line amount in cents.
 *
 * - Same product (proven by the replacement's own `productGid` equalling the
 *   line's product): exactly the returned line total. No price is read.
 * - Different product (P-B = A, Q1 = A): with P/Pd the paid unit in exact
 *   cents, L = list(original), R = list(replacement), S = the replacement's
 *   selling price today —
 *     depth ≥ 1 (P ≥ L·Pd) → unit = S;
 *     otherwise unit = min(S, roundHalfUp(R·P / (L·Pd))):
 *   the customer's own discount carried to the replacement's full price, or
 *   today's price if that is lower — never both. × quantity.
 *   Refusals, in this order: replacement-no-price (S null or 0) →
 *   compare-at-unreadable (replacement) → original-no-price →
 *   compare-at-unreadable (original) → no-depth (L = 0 or P = 0).
 *
 * The replacement must exist and be offered (`isOfferedProduct`): a saved
 * replacement whose product left ACTIVE has to be chosen again.
 */
export function replacementCents(input: {
  lineProductGid: string;
  /** The paid unit in exact cents (lib/basket.ts `paidUnitFraction`). */
  paidUnit: CentsFraction;
  quantity: number;
  returnedCents: number;
  original: Found;
  replacementId: string | null;
  replacement: VariantFact | undefined;
}): { ok: true; cents: number } | { ok: false; failure: LineFailure } {
  const { replacement, original } = input;
  const fail = (reason: UnpriceableReason): { ok: false; failure: LineFailure } => ({
    ok: false,
    failure: {
      reason,
      role: "replacement",
      variantId: replacement && replacement.kind !== "invalid" ? replacement.variantGid : input.replacementId,
    },
  });
  const failOriginal = (reason: UnpriceableReason): { ok: false; failure: LineFailure } => ({
    ok: false,
    failure: { reason, role: "original", variantId: original.variantGid },
  });

  if (input.replacementId === null) return fail("replacement-unselected");
  if (replacement?.kind === "invalid") return fail("invalid-input");
  if (!replacement || replacement.kind === "absent") return fail("replacement-absent");
  if (!isOfferedProduct({ productStatus: replacement.status })) return fail("replacement-not-offerable");

  if (replacement.productGid === input.lineProductGid) {
    return { ok: true, cents: input.returnedCents };
  }

  // A €0 garment is a catalogue error, never free goods (rev 4.1 #4).
  const S = replacement.priceCents;
  if (S === null || S === 0) return fail("replacement-no-price");
  const R = listCents(replacement);
  if (R === null) return fail("compare-at-unreadable");
  if (original.priceCents === null) return failOriginal("original-no-price");
  const L = listCents(original);
  if (L === null) return failOriginal("compare-at-unreadable");
  const { n: P, d: Pd } = input.paidUnit;
  // An undefined depth is refused, never made free (rev 3 R2).
  if (L === 0 || P === BigInt(0)) {
    return { ok: false, failure: { reason: "no-depth", role: "line", variantId: null } };
  }

  const fullDepth = P >= BigInt(L) * Pd;
  const unit = fullDepth ? BigInt(S) : minBig(BigInt(S), roundHalfUp(BigInt(R) * P, BigInt(L) * Pd));
  const cents = toCents(unit * BigInt(input.quantity));
  if (cents === null) return { ok: false, failure: { reason: "invalid-input", role: "line", variantId: null } };
  return { ok: true, cents };
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
