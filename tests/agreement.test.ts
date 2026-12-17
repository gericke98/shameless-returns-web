import { describe, expect, it } from "vitest";
import { buildAgreement, creditTotal, shownTotalEuros } from "@/lib/agreement";
import type { ValuedLine } from "@/lib/basket";
import { allocateCents, MAX_CENTS, percentCents, sumCents } from "@/lib/exactMoney";
import { agreed } from "./support/agreed";

const ret = (id: number, cents: number, quantity = 1): ValuedLine => ({
  id,
  action: "DEVOLUCIÓN",
  quantity,
  returnedCents: cents,
  replacementCents: 0,
});
const swap = (id: number, cents: number, replacement: number): ValuedLine => ({
  id,
  action: "CAMBIO",
  quantity: 1,
  returnedCents: cents,
  replacementCents: replacement,
});
const fee = { returnLegCents: 500, outboundLegCents: 0, feeCents: 500, selfBooked: false };

describe("buildAgreement", () => {
  it("owes a cheaper swap its difference, on the exchanged line", () => {
    const a = agreed({ ...fee, lines: [swap(1, 10000, 6000)], tender: "refund" });

    expect(a.netCents).toBe(3500);
    expect(a.owedCents).toBe(3500);
    expect(a.lines[0].payCents).toBe(3500);
    expect(a.stripeChargeCents).toBe(0);
  });

  it("charges one fee per basket, not per line", () => {
    const a = agreed({ ...fee, lines: [ret(1, 5500), ret(2, 5500)], tender: "refund" });

    expect(a.owedCents).toBe(10500);
    expect(a.lines.map((l) => l.payCents)).toEqual([5250, 5250]);
  });

  it("lets a refund line pay for an upgrade instead of being refunded again", () => {
    // Return 30.00, swap 50.00 → 100.00: owes 20.00 + 5.00 fee through Stripe.
    const a = agreed({
      ...fee,
      lines: [ret(1, 3000), swap(2, 5000, 10000)],
      tender: "refund",
    });

    expect(a.stripeChargeCents).toBe(2500);
    expect(a.owedCents).toBe(0);
    expect(a.lines.map((l) => l.payCents)).toEqual([0, 0]);
    expect(a.lines[1].stripeFundedCents).toBe(2500);
  });

  it("pays credit at 115%, rounded half up, and shows that number", () => {
    const a = agreed({ ...fee, lines: [ret(1, 3530)], tender: "credit" });

    // (35.30 − 5.00) × 1.15 = 34.845 → 34.85
    expect(a.owedCents).toBe(3485);
    expect(shownTotalEuros(a)).toBe(34.85);
  });

  it("never inflates a charge with the credit bonus", () => {
    const a = agreed({
      ...fee,
      lines: [swap(1, 4000, 6000)],
      tender: "credit",
    });

    expect(a.stripeChargeCents).toBe(2500);
    expect(shownTotalEuros(a)).toBe(-25);
  });

  it("waives a shortfall under Stripe's minimum", () => {
    const a = agreed({ ...fee, lines: [swap(1, 4000, 4030)], tender: "refund" });

    expect(a.netCents).toBe(-530);
    expect(a.stripeChargeCents).toBe(530);
    const small = agreed({
      returnLegCents: 0,
      outboundLegCents: 0,
      feeCents: 0,
      selfBooked: false,
      lines: [swap(1, 4000, 4030)],
      tender: "refund",
    });
    expect(small.stripeChargeCents).toBe(0);
    expect(small.waivedCents).toBe(30);
  });

  it("the total shown is the real charge: a waived 1–49 c shortfall shows the free path, 50 c is charged (rev 4.1 #5)", () => {
    const at = (shortfall: number) =>
      agreed({
        returnLegCents: 0,
        outboundLegCents: 0,
        feeCents: 0,
        selfBooked: false,
        lines: [swap(1, 4000, 4000 + shortfall)],
        tender: "refund",
      });
    for (const cents of [1, 49]) {
      const a = at(cents);
      expect(a.netCents).toBe(-cents); // accounting net unchanged
      expect(a.stripeChargeCents).toBe(0);
      expect(shownTotalEuros(a)).toBe(0);
    }
    const charged = at(50);
    expect(charged.stripeChargeCents).toBe(50);
    expect(shownTotalEuros(charged)).toBe(-0.5);
    // An even swap shows exactly 0 (never -0).
    expect(Object.is(shownTotalEuros(at(0)), 0)).toBe(true);
  });

  it("charges a self-booked return only the outbound leg", () => {
    const a = agreed({
      returnLegCents: 500,
      outboundLegCents: 300,
      feeCents: 800,
      selfBooked: true,
      lines: [ret(1, 5000)],
      tender: "refund",
    });

    expect(a.chargedFeeCents).toBe(300);
    expect(a.owedCents).toBe(4700);
  });

  it("gives out every cent, by the lines' own quotas: largest remainder, never by position (rev 4.5 F6)", () => {
    const a = agreed({
      ...fee,
      lines: [ret(1, 1000), ret(2, 1000), ret(3, 1001)],
      tender: "refund",
    });

    // owed 2501 over weights 1000/1000/1001: quotas 833.39, 833.39, 834.22
    // → floors 833/833/834 and the 1 cent left goes to the largest remainder,
    // a tie between rows 1 and 2 (equal weights) broken by the lower id.
    expect(a.lines.map((l) => l.payCents)).toEqual([834, 833, 834]);
    expect(a.residualCents).toBe(0);
    // The same lines in another order: the same shares, by id.
    const reversed = agreed({ ...fee, lines: [ret(3, 1001), ret(2, 1000), ret(1, 1000)], tender: "refund" });
    expect(new Map(reversed.lines.map((l) => [l.id, l.payCents]))).toEqual(new Map([[1, 834], [2, 833], [3, 834]]));
  });

  it("a 1-cent payout over two paying lines goes to one of them: no residual, no line left at 0 with money owed (rev 4.5 F6)", () => {
    // Two lines worth 2000 each, net 1 cent: the old floor split gave each 0
    // and left the cent as a residual admission held `residual-without-paying-line`.
    const a = agreed({
      returnLegCents: 0,
      outboundLegCents: 0,
      feeCents: 3999,
      selfBooked: false,
      lines: [ret(7, 2000), ret(4, 2000)],
      tender: "refund",
    });
    expect(a.owedCents).toBe(1);
    expect(a.residualCents).toBe(0);
    expect(new Map(a.lines.map((l) => [l.id, l.payCents]))).toEqual(new Map([[4, 1], [7, 0]]));
  });

  it("funds replacements with every cent Stripe took (rev 4.5 F6)", () => {
    // Charge 1001 over two equal replacements: 501 + 500, the tie to the lower id.
    const a = agreed({
      returnLegCents: 0,
      outboundLegCents: 0,
      feeCents: 1,
      selfBooked: false,
      lines: [swap(9, 3000, 3500), swap(5, 3000, 3500)],
      tender: "refund",
    });
    expect(a.stripeChargeCents).toBe(1001);
    expect(new Map(a.lines.map((l) => [l.id, l.stripeFundedCents]))).toEqual(new Map([[5, 501], [9, 500]]));
  });

  it("conserves money on random baskets", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 10000; run++) {
      const lines = Array.from({ length: 1 + rand(4) }, (_, i) =>
        rand(2) ? ret(i, 100 + rand(20000), 1 + rand(2)) : swap(i, 100 + rand(20000), rand(20000))
      );
      const legs = { returnLegCents: rand(1500), outboundLegCents: rand(1500) };
      const a = agreed({
        ...legs,
        feeCents: legs.returnLegCents + legs.outboundLegCents,
        selfBooked: rand(4) === 0,
        lines,
        tender: rand(2) ? "credit" : "refund",
      });

      expect(a.returnedValueCents - a.replacementValueCents - a.chargedFeeCents).toBe(a.netCents);
      expect(a.lines.reduce((s, l) => s + l.payCents, 0)).toBe(a.owedCents);
      expect(a.residualCents).toBe(0);
      const replacements = a.lines.reduce((s, l) => s + l.replacementCents, 0);
      expect(a.lines.reduce((s, l) => s + l.stripeFundedCents, 0)).toBe(replacements > 0 ? a.stripeChargeCents : 0);
      expect(a.stripeChargeCents + a.waivedCents).toBe(Math.max(0, -a.netCents));
      if (a.netCents <= 0) expect(a.owedCents).toBe(0);
    }
  });
});

describe("creditTotal", () => {
  it("rounds half up in integer arithmetic", () => {
    expect(creditTotal(30)).toBe(35); // 34.5 → 35
    expect(creditTotal(3030)).toBe(3485); // 3484.5 → 3485
    expect(creditTotal(100)).toBe(115);
  });
});

describe("overflow is refused at the totals, before any integer column (rev 4.5 F2)", () => {
  const EUR_12M = 1_200_000_000;
  it("two valid €12m refund lines: the sum does not fit, so there is no agreement", () => {
    expect(buildAgreement({ ...fee, lines: [ret(1, EUR_12M), ret(2, EUR_12M)], tender: "refund" })).toEqual({
      ok: false,
      reason: "invalid-input",
    });
  });

  it("one €19m refund fits in cash and not in credit at 115 %", () => {
    const line = [ret(1, 1_900_000_000)];
    expect(buildAgreement({ ...fee, lines: line, tender: "refund" }).ok).toBe(true);
    expect(buildAgreement({ ...fee, lines: line, tender: "credit" })).toEqual({ ok: false, reason: "invalid-input" });
  });

  it("a charge of replacement plus fee that does not fit is refused", () => {
    expect(
      buildAgreement({ ...fee, lines: [swap(1, 100, MAX_CENTS)], tender: "refund" })
    ).toEqual({ ok: false, reason: "invalid-input" });
  });

  it("the largest amounts that fit are kept exactly", () => {
    const a = agreed({ returnLegCents: 0, outboundLegCents: 0, feeCents: 0, selfBooked: false, lines: [ret(1, MAX_CENTS - 1), ret(2, 1)], tender: "refund" });
    expect(a.owedCents).toBe(MAX_CENTS);
    expect(a.lines.map((l) => l.payCents)).toEqual([MAX_CENTS - 1, 1]);
  });
});

describe("the exact-money layer's checked arithmetic (rev 4.5 F2, F6)", () => {
  it("sumCents is exact and refuses a sum past an integer column", () => {
    expect(sumCents([MAX_CENTS - 1, 1])).toBe(MAX_CENTS);
    expect(sumCents([MAX_CENTS, 1])).toBeNull();
    expect(sumCents([-1])).toBeNull();
    expect(sumCents([])).toBe(0);
  });

  it("percentCents is half-up and refuses what does not fit", () => {
    expect(percentCents(30, 115)).toBe(35);
    expect(percentCents(1_867_377_084, 115)).toBe(MAX_CENTS - 0); // 2147483646.6 → 2147483647
    expect(percentCents(1_867_377_085, 115)).toBeNull();
  });

  it("allocateCents gives out every cent at 2^31 scale, exactly (a float product would not)", () => {
    const r = allocateCents(MAX_CENTS, [
      { id: 1, weight: MAX_CENTS },
      { id: 2, weight: MAX_CENTS - 1 },
      { id: 3, weight: 3 },
    ])!;
    expect([...r.shares.values()].reduce((a, b) => a + b, 0)).toBe(MAX_CENTS);
    expect(r.unallocated).toBe(0);
  });

  it("allocateCents with nothing to weigh allocates nothing", () => {
    expect(allocateCents(10, [{ id: 1, weight: 0 }, { id: 2, weight: 0 }])).toEqual({
      shares: new Map([[1, 0], [2, 0]]),
      unallocated: 10,
    });
  });

  it("allocateCents refuses a duplicate line id: a share is keyed by its line", () => {
    expect(allocateCents(10, [{ id: 1, weight: 1 }, { id: 1, weight: 1 }])).toBeNull();
  });

  it("each share is the floor or the ceiling of its exact quota, on random cases", () => {
    let seed = 11;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 5000; run++) {
      const lines = Array.from({ length: 1 + rand(5) }, (_, i) => ({ id: 100 - i * 7, weight: rand(50000) }));
      const total = rand(100000);
      const r = allocateCents(total, lines)!;
      const sum = lines.reduce((s, l) => s + l.weight, 0);
      if (sum === 0) continue;
      expect([...r.shares.values()].reduce((a, b) => a + b, 0)).toBe(total);
      for (const l of lines) {
        const quota = (total * l.weight) / sum;
        expect(r.shares.get(l.id)!).toBeGreaterThanOrEqual(Math.floor(quota));
        expect(r.shares.get(l.id)!).toBeLessThanOrEqual(Math.ceil(quota));
      }
    }
  });
});
