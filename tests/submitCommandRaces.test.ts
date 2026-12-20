import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pg16Available, startPg16 } from "./support/pg16";
import { customerCtx } from "./support/verified";
import { transactionsOver } from "@/db/transactions";

// F4-2 R5, layer "races": a duplicate submit command (a double tap, a retried
// POST) on two real connections (PostgreSQL 16, tests/support/pg16.ts). The
// UNIQUE (order_id, command_id) decides; the loser answers as the winner's
// replay. One submission, one Checkout session, one answer.

const target: { db: any; transact: (s: any) => Promise<any>; readQuery: (s: any) => Promise<any> } = {
  db: null,
  transact: async () => [],
  readQuery: async () => ({ rows: [] }),
};
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return target.db;
    },
    transact: (s: any) => target.transact(s),
    readQuery: (s: any) => target.readQuery(s),
  } as any)
);
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/server/returnSubmission", () => ({ agreementEmailLocale: async () => "es", persistOrderLocale: async () => {} }));
vi.mock("@/lib/settlement/stockGate", () => ({ acceptCoverage: async () => ({ kind: "covered" }) }));

const ORDER = "13221047697734";
const order = {
  id: ORDER,
  orderNumber: "#311174",
  email: "customer@example.com",
  shippingCountry: "Spain",
  shippingZip: "28013",
  locale: "es",
  products: [{ id: 1, lineItemId: "11", new_variant_id: "gid://shopify/ProductVariant/9", reason: "size", notes: null }],
};
// Paid: an upgrade (returned 40.00, replacement 60.00) — the customer owes 20.00 + fee.
const PAID = [{ id: 1, action: "CAMBIO", quantity: 1, returnedCents: 4000, replacementCents: 6000 }];
// Free: a refund of 50.00 — money comes back, so the payout is part of the terms.
const REFUND = [{ id: 1, action: "DEVOLUCIÓN", quantity: 1, returnedCents: 5000, replacementCents: 0 }];
const world = vi.hoisted(() => ({ basket: null as any, starts: [] as string[] }));
/** The submit's one valuation (V4): `world.basket` at €5.00 / €8.50 legs. */
async function loaded() {
  const { pricedBasket } = await import("./support/proposal");
  const { sameZone } = await import("@/lib/fees");
  return pricedBasket(world.basket, {
    order,
    legs: sameZone([{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }]),
    replacementOf: () => "gid://shopify/ProductVariant/9",
  });
}
vi.mock("@/lib/loadBasket", () => ({ loadBasket: async () => loaded() }));
vi.mock("@/db/fees", () => ({
  getFeeTable: async () => ({ "*": [{ maxGrams: 2147483647, returnFeeCents: 500, exchangeFeeCents: 850 }] }),
}));
vi.mock("@/db/queries", () => ({
  getOrderTotal: async () => ({ id: ORDER, fulfillments: [] }),
  getOrderById: async () => order,
  getOrderDeliveries: async () => ({ orderedAt: new Date(), fulfillments: [{ status: "SUCCESS", deliveredAt: new Date().toISOString() }] }), // received today: window open
}));
vi.mock("@/lib/fulfillmentLines", () => ({
  resolveFulfillmentLineItems: async (lines: Array<{ productsorderId: number }>) =>
    new Map(lines.map((l) => [l.productsorderId, `gid://shopify/FulfillmentLineItem/${l.productsorderId}`])),
}));
const stripe = vi.hoisted(() => ({ created: [] as string[], expired: [] as string[], byKey: new Map<string, any>() }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          const key = options?.idempotencyKey ?? "";
          if (stripe.byKey.has(key)) return stripe.byKey.get(key);
          stripe.created.push(key);
          const session = { id: `cs_${stripe.created.length}`, url: `https://stripe.test/${stripe.created.length}` };
          stripe.byKey.set(key, session);
          return session;
        },
        expire: async (id: string) => {
          stripe.expired.push(id);
          return { id, status: "expired" };
        },
        retrieve: async (id: string) => ({ id, status: "expired" }),
      },
    },
  }),
}));
// A tap held between its lookup (a miss) and its proposal, so a winner can
// commit in that gap on the other connection.
const gate = vi.hoisted(() => ({ afterMiss: null as null | (() => Promise<void>) }));
vi.mock("@/lib/server/submissionScope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/submissionScope")>();
  return {
    ...actual,
    commandSubmission: async (...args: Parameters<typeof actual.commandSubmission>) => {
      const found = await actual.commandSubmission(...args);
      if (!found && gate.afterMiss) {
        const step = gate.afterMiss;
        gate.afterMiss = null;
        await step();
      }
      return found;
    },
  };
});
vi.mock("@/lib/lifecycle/run", () => ({
  startLifecycle: async (_o: string, submissionId: string) => {
    world.starts.push(submissionId);
    return { runId: "r", recorded: true };
  },
}));


describe.skipIf(!pg16Available)("a duplicate submit command under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q = async (text: string, params: any[] = []) => (await env.pool.query(text, params)).rows;

  beforeAll(async () => {
    env = await startPg16();
    target.db = new Proxy(env.db, {
      get: (db, key) =>
        key === "execute" ? async (statement: any) => ({ rows: (await target.transact([statement]))[0] ?? [] }) : Reflect.get(db, key),
    });
    target.readQuery = (s) => env.readQuery(s);
    target.transact = transactionsOver(async (statements, mode) => {
      const client = await env.pool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${mode.readOnly ? " READ ONLY" : ""}`);
        const out: any[][] = [];
        for (const s of statements) out.push((await client.query(s.sql, s.params as any[])).rows);
        await client.query("COMMIT");
        return out;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }).transact;
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  });

  const shownNow = async (payout: "refund" | "credit") => {
    const { shownFor } = await import("./support/proposal");
    return shownFor(await loaded(), payout === "credit", "CORREOS");
  };
  type Shown = Awaited<ReturnType<typeof shownNow>>;
  const submit = async (commandId: string, payout: "refund" | "credit" = "refund", shown?: Shown) => {
    const { submitReturnHandler } = await import("@/lib/server/handlers/customer/submitReturn");
    // Both taps of one command send the terms that tab showed (the same).
    return submitReturnHandler(await customerCtx(ORDER), { payout, shownTerms: shown ?? (await shownNow(payout)), commandId });
  };
  const fresh = async (basket: typeof PAID) => {
    await env.reset();
    stripe.created.length = 0;
    stripe.expired.length = 0;
    stripe.byKey.clear();
    world.starts.length = 0;
    world.basket = basket;
    gate.afterMiss = null;
  };

  it.each([
    ["paid", () => PAID],
    ["free", () => REFUND],
  ])("%s: one submission, at most one Checkout session, and both taps get the same answer", async (_l, basket) => {
    for (let round = 0; round < 6; round++) {
      await env.reset();
      stripe.created.length = 0;
      stripe.byKey.clear();
      world.starts.length = 0;
      world.basket = basket();
      const C = crypto.randomUUID();
      const [a, b] = await Promise.all([submit(C), submit(C)]);
      expect(a).toMatchObject({ ok: true });
      expect(b).toEqual(a);
      const rows = await q(`SELECT id, state FROM return_submissions`);
      expect(rows).toHaveLength(1);
      if (basket() === PAID) expect(stripe.created).toHaveLength(1);
      else expect(world.starts).toEqual([rows[0].id]);
    }
  });

  it.each([
    ["paid", () => PAID],
    ["free", () => REFUND],
  ])("%s, DIFFERENT payloads under one id at once: one proposal, the other is command-reused; each replays as itself", async (_l, basket) => {
    for (let round = 0; round < 6; round++) {
      await fresh(basket());
      const C = crypto.randomUUID();
      const [refund, credit] = await Promise.all([submit(C, "refund"), submit(C, "credit")]);
      const rows = await q(`SELECT id, command_payload FROM return_submissions`);
      expect(rows).toHaveLength(1);
      // The stored request says who won; the other never answers as it.
      const refundWon = rows[0].command_payload.payout === "refund";
      const [won, lost] = refundWon ? [refund, credit] : [credit, refund];
      expect(won).toMatchObject({ ok: true });
      expect(lost).toEqual({ ok: false, reason: "command-reused" });
      expect(await submit(C, refundWon ? "refund" : "credit")).toEqual(won);
      expect(await submit(C, refundWon ? "credit" : "refund")).toEqual(lost);
      if (basket() === PAID) expect(stripe.created).toHaveLength(1);
      else expect(world.starts).toEqual([rows[0].id]);
      expect(stripe.expired).toEqual([]);
    }
  });

  it.each([
    ["paid, same payload", () => PAID, "refund", "replay"],
    ["free, same payload", () => REFUND, "refund", "replay"],
    ["paid, different payload", () => PAID, "credit", "command-reused"],
    ["free, different payload", () => REFUND, "credit", "command-reused"],
  ] as const)("%s: a winner committed after the duplicate's lookup, whose basket is then refused → the stored winner answers", async (_l, basket, payout, expected) => {
    for (const refusal of ["none", "nothing-selected", "terms-changed"] as const) {
      await fresh(basket());
      const C = crypto.randomUUID();
      const shown = await shownNow(payout);
      let first: Awaited<ReturnType<typeof submit>> | null = null;
      gate.afterMiss = async () => {
        first = await submit(C);
        // What the duplicate's own valuation reads next.
        if (refusal === "nothing-selected") world.basket = [];
        if (refusal === "terms-changed") world.basket = [{ ...basket()[0], returnedCents: 4500 }];
      };
      const late = await submit(C, payout, shown);
      expect(first).toMatchObject({ ok: true });
      expect(late).toEqual(expected === "replay" ? first : { ok: false, reason: "command-reused" });
      const rows = await q(`SELECT id, command_payload ->> 'payout' AS payout FROM return_submissions`);
      expect(rows).toEqual([{ id: expect.any(String), payout: "refund" }]);
      if (basket() === PAID) expect(stripe.created).toHaveLength(1);
      else expect(world.starts).toEqual([rows[0].id]);
      expect(await q(`SELECT 1 FROM ops_alerts WHERE dedupe_key LIKE 'submit-refused:%'`)).toEqual([]);
    }
  });
});
