import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// Codex verify 3 (P1): auto-approve observes each parcel, then settles on the
// parcel's STORED count. When the observation is refused (a submission joined
// the parcel after the member freeze: nothing written), the stored count is
// the previous one, and this run's Amphora read may contradict it. Here, over
// the real SQL: the real route, the real observer write and its frozen-member
// lock assertion, the real receipt coverage, and the real `insertAdmission`
// (its reservations and operations) — the plan from the seed fixture, as
// settleSubmission would admit it. Mocked: the orders read, Shopify's return
// statuses, Amphora's by-id read, and the ops alert.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

const env = settlementDatabase();
/** Runs once, right after the observer froze its member set (the read of the parcel's members). */
const afterFreeze = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: async (s: any) => {
      const result: any = await env.readQuery(s);
      const rows = result?.rows ?? [];
      const membersRead = rows.length > 0 && rows.every((r: any) => Object.keys(r).join() === "submission_id");
      if (membersRead && afterFreeze.run) {
        const run = afterFreeze.run;
        afterFreeze.run = null;
        await run();
      }
      return result;
    },
  } as any)
);

const world = vi.hoisted(() => ({ amphora: [] as any[] }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => world.amphora.filter((r) => ids.includes(r.id)),
}));
vi.mock("@/db/queries", async () => ({
  getOrdersWithUnsettledReturns: async () => {
    const q = async (t: string) => (await env.pg.query<any>(t)).rows;
    const orders = await q(`SELECT id, order_number FROM orders ORDER BY id`);
    const products = await q(`SELECT id, order_id, confirmed, refunded, return_id FROM productsorder WHERE confirmed IS TRUE`);
    return orders
      .map((o: any) => ({ id: o.id, orderNumber: o.order_number, products: products.filter((p: any) => p.order_id === o.id) }))
      .filter((o: any) => o.products.some((p: any) => !p.refunded));
  },
  getReturnStatusesByIds: async () => ({ "gid://shopify/Return/1": "OPEN" }),
}));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));

// Settlement: exactly the admission settleSubmission would write — the real
// statement, with the seed's plan.
const seeded = vi.hoisted(() => new Map<string, any>());
vi.mock("@/lib/settlement/legacy", () => ({
  submissionForRow: async (_orderId: string, id: number) => {
    for (const s of Array.from(seeded.values())) if (s.lines.some((l: any) => l.productsorderId === id)) return { ok: true, submissionId: s.id };
    return { ok: false, held: "no-such-line" };
  },
}));
vi.mock("@/lib/settlement/settle", () => ({
  settleSubmission: async (_cap: unknown, submissionId: string, ids: number[]) => {
    const s = seeded.get(submissionId);
    const plan = planFor(s);
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    const written = await insertAdmission(sys, { submissionId, rows: ids, seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment });
    return {
      submissionId,
      settled: written.admitted,
      lines: ids.map((id) => ({ productsorderId: id, status: written.admitted ? "paid" : "held" })),
      reason: written.admitted ? undefined : "admission-refused",
    };
  },
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

async function call() {
  const { GET } = await import("@/app/api/cron/auto-approve/route");
  const res = await GET(new Request("https://example.com/api/cron/auto-approve", { headers: { authorization: "Bearer s3cret" } }));
  return { status: res.status, body: await res.json() };
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  seeded.clear();
  afterFreeze.run = null;
  process.env.CRON_SECRET = "s3cret";
  process.env.AUTO_APPROVE_ENABLED = "true";
});

describe("auto-approve — a refused observation is no basis for settlement (Codex verify 3)", () => {
  it("stored 1 per SKU, Amphora now counts 0, a member joins mid-observation: held, zero reservations, zero operations", async () => {
    // A: two garments; the parcel's STORED count (an earlier observation) is one of each.
    const a = await seedSubmission(env.pg, { lines: [line(1), line(2)], parcel: { received: "all" } });
    seeded.set(a.id, a);
    const reg = a.registrationId!;
    // C: another submission of the order that will join the parcel.
    const c = await seedSubmission(env.pg, { lines: [line(3)], parcel: false });
    await q(`UPDATE productsorder SET confirmed = false WHERE id = 3`); // not in this run's selection
    // This run's Amphora read: counted, and NOTHING received.
    world.amphora = [{
      id: `RET ${reg}`, order_id: "SHP 100", external_id: "100", internal_status: "RECEIVED",
      time_received: "2026-08-17T12:56:05", time_processed: "2026-08-17T13:00:00",
      items: [{ sku: "SKU-1", quantity: "1", quantity_received: "0" }, { sku: "SKU-2", quantity: "1", quantity_received: "0" }],
    }];
    // C joins between the observer's member freeze and its locks.
    afterFreeze.run = async () => {
      await q(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
               VALUES ($1, '100', $2, 'gid://shopify/Return/1', 'lifecycle')`, [reg, c.id]);
      await q(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, '100', 'AMPHORA', $2)`, [c.id, reg]);
    };

    const first = await call();
    expect(first.status).toBe(200);
    expect(afterFreeze.run).toBeNull(); // the join happened inside the observation
    expect(first.body.held).toEqual([{ order: "#100", reason: "receipt:observation-refused" }]);
    expect(await q(`SELECT count(*)::int AS n FROM receipt_reservations WHERE source <> 'historical'`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
    // The stored count is still the old one: nothing was observed this run.
    expect(await q(`SELECT received_items FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ received_items: { "SKU-1": 1, "SKU-2": 1 } }]);

    // The next tick observes with the new member set: the fresh zero is stored, the lines are short.
    const next = await call();
    expect(await q(`SELECT received_items FROM parcel_registrations WHERE id = $1`, [reg])).toEqual([{ received_items: { "SKU-1": 0, "SKU-2": 0 } }]);
    expect(next.body.held[0].reason).toMatch(/^receipt:short:/);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });
});
