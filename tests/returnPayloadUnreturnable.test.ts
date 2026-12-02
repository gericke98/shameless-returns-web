import { describe, expect, it } from "vitest";
import { buildReturnInput } from "@/lib/returnPayload";

// Order #310828 (Urtė Petrauskaitė). Her order had two pairs of jeans, both
// carrying `action = DEVOLUCIÓN` from an earlier submission. On 2026-09-14 one
// of them was given a 0.00 EUR refund in the Shopify admin, which drops that
// line's `refundableQuantity` to 0, and Shopify rejected the WHOLE mutation:
//
//   returnInput.returnLineItems.0.quantity
//   "Return line item has an invalid quantity."
//
// That used to be handled by DROPPING the dead line here — which let a paid
// line quietly leave its own return. F4-1 T9.5 (D-T9a) moved the rule: the
// agreement is checked whole before anything is built
// (lib/lifecycle/agreementCheck.ts, tests/agreementCheck.test.ts), and a line
// Shopify will not take back refuses the agreement, by name. What reaches
// `buildReturnInput` is checked, and it sends all of it.

const FLI_GOOD = "gid://shopify/FulfillmentLineItem/19625098150214";
const FLI_DEAD = "gid://shopify/FulfillmentLineItem/19625098182982";

const icon = { variant_id: "55904239747398", fulfillmentLineItemId: FLI_GOOD, quantity: 1, action: "DEVOLUCIÓN", reason: "DISLIKE", notes: "", new_variant_id: null };
const flare = { variant_id: "56000013893958", fulfillmentLineItemId: FLI_DEAD, quantity: 1, action: "DEVOLUCIÓN", reason: "TOO_SMALL", notes: "", new_variant_id: null };

const build = (lines: any[]) => buildReturnInput("13172075168070", lines, 5, { includeExchangeItems: false });

describe("buildReturnInput is total (T9.5): it never drops a line it is given", () => {
  it("sends both pairs: whether one is still refundable was decided before, by checkAgreement", () => {
    expect(build([icon, flare]).returnLineItems.map((l) => l.fulfillmentLineItemId)).toEqual([FLI_GOOD, FLI_DEAD]);
  });

  it("sends the agreed quantity as agreed", () => {
    expect(build([{ ...icon, quantity: 2 }]).returnLineItems[0].quantity).toBe(2);
  });
});
