// The payout tender is the customer's explicit choice, never a default
// (#312385: a pre-selected "store credit" paid a customer in gift cards).
import { beforeEach, describe, expect, it, vi } from "vitest";

const proposeSubmission = vi.hoisted(() => vi.fn());

// FX §#1: Amphora covers every replacement here; refusals are tested in tests/submissionStockRefusal.test.ts.
vi.mock("@/lib/settlement/stockGate", () => ({ acceptCoverage: async () => ({ kind: "covered" }) }));
vi.mock("@/db/fees", () => ({ getFeeTable: vi.fn(async () => ({})) }));
vi.mock("@/db/queries", () => ({ getOrderTotal: vi.fn(async () => ({})) }));
// proposeCurrentSelection saves through proposeAgreement (F4-1 T9.2).
vi.mock("@/lib/server/checkoutSettlement", () => ({ proposeAgreement: proposeSubmission }));
vi.mock("@/lib/fees", () => ({
  resolveFee: vi.fn(() => ({ feeCents: 500, returnLegCents: 500, outboundLegCents: 0 })),
}));
vi.mock("@/lib/fulfillmentLines", () => ({
  resolveFulfillmentLineItems: vi.fn(
    async (sel: Array<{ productsorderId: number }>) =>
      new Map(sel.map((s) => [s.productsorderId, `gid://shopify/FulfillmentLineItem/${s.productsorderId}`]))
  ),
}));

import { proposeCurrentSelection as propose } from "@/lib/submissionProposal";
import { vid, vsub } from "./support/verified";
import { pricedBasket, shownFor, valued as line } from "./support/proposal";
import { aCommand } from "./support/submitCommand";

/** The basket the caller valued once (V4), and the terms the customer was shown for it. */
const basketLines = { value: [] as ReturnType<typeof line>[] };
const proposeFor = (isCredit: boolean | null) => {
  const loaded = pricedBasket(basketLines.value);
  return propose(vid("o1"), loaded, isCredit, "CORREOS", shownFor(loaded, isCredit, "CORREOS"), aCommand());
};

/** The proposal, or null for a refusal (F1: refusals are values, not throws). */
const proposeCurrentSelection = async (_id: string, isCredit: boolean | null, _method: "CORREOS") => {
  const result = await proposeFor(isCredit);
  return result.ok ? result.proposal : null;
};

describe("proposeCurrentSelection tender", () => {
  beforeEach(() => {
    proposeSubmission.mockReset();
    proposeSubmission.mockResolvedValue({ ok: true, submission: vsub("o1", "sub-1") });
  });

  it("refuses to save terms when money comes back and no payout was chosen", async () => {
    basketLines.value = [line(1, 7800), line(2, 7800)];
    expect(await proposeFor(null)).toEqual({ ok: false, reason: "payout-required" });
    expect(proposeSubmission).not.toHaveBeenCalled();
  });

  it("saves credit only when credit was chosen", async () => {
    basketLines.value = [line(1, 7800), line(2, 7800)];
    const p = await proposeCurrentSelection("o1", true, "CORREOS");
    expect(p?.agreement.tender).toBe("credit");
    expect(p?.agreement.owedCents).toBe(17365); // (15600 − 500) × 1.15
  });

  it("saves a card refund when the card was chosen", async () => {
    basketLines.value = [line(1, 7800), line(2, 7800)];
    const p = await proposeCurrentSelection("o1", false, "CORREOS");
    expect(p?.agreement.tender).toBe("refund");
    expect(p?.agreement.owedCents).toBe(15100);
  });

  it("needs no choice when nothing comes back (an exchange the customer pays for)", async () => {
    basketLines.value = [line(1, 5000, 9000)];
    const p = await proposeCurrentSelection("o1", null, "CORREOS");
    expect(p?.agreement.owedCents).toBe(0);
    expect(proposeSubmission).toHaveBeenCalledOnce();
  });

  it("answers submission-in-progress when another proposal won the race", async () => {
    basketLines.value = [line(1, 7800)];
    proposeSubmission.mockResolvedValue({ ok: false, reason: "submission-in-progress" });
    expect(await proposeFor(false)).toEqual({ ok: false, reason: "submission-in-progress" });
  });

  it("F5c: passes previous-return-paid through (the earlier proposal was paid and accepted)", async () => {
    basketLines.value = [line(1, 7800)];
    proposeSubmission.mockResolvedValue({ ok: false, reason: "previous-return-paid" });
    expect(await proposeFor(false)).toEqual({ ok: false, reason: "previous-return-paid" });
  });

  it("answers nothing-selected for an empty basket", async () => {
    basketLines.value = [];
    expect(await proposeFor(false)).toEqual({ ok: false, reason: "nothing-selected" });
  });
});
