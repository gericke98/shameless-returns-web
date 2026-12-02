import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { vid } from "./support/verified";

// F4-1 G1: the cutover backfill of pre-lifecycle submissions' Amphora return
// ids. Real 0017 SQL on PGlite; Amphora is a fake with two views — by order
// name (which lags) and by id (the truth).

const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));

type Ret = { id: string; order_id: string | null; external_id: string | null; internal_status: string; name: string };
const amphora = { byName: [] as Ret[], byId: [] as Ret[], nameCalls: [] as string[][], idCalls: [] as string[][] };
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByOrderNames: async (names: string[]) => {
    amphora.nameCalls.push([...names]);
    return amphora.byName.filter((r) => names.includes(r.name));
  },
  getAmphoraReturnsByIds: async (ids: string[]) => {
    amphora.idCalls.push([...ids]);
    return amphora.byId.filter((r) => ids.includes(r.id));
  },
}));

import { backfillAmphoraReturnIds } from "@/lib/server/backfillAmphoraReturnIds";
import { storedAmphoraReturns } from "@/lib/server/amphoraReturnOf";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const sub = (n: number) => `11111111-1111-4111-8111-00000000000${n}`;
const mint = (orderId: string) => vid(orderId);

async function order(id: string) {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ($1, $2, 0, 'a@example.com', 'Ana Ruiz', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`,
    [id, `#${id}`]);
}
/** An accepted pre-lifecycle submission (no shipment, processing_at NULL), as legacy admission records it. */
async function legacy(n: number, orderId: string, method = "AMPHORA", state = "accepted") {
  await order(orderId);
  await q(`INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at)
           VALUES ($1, $2, $3, 'legacy', 'credit', $4, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now())`, [sub(n), orderId, state, method]);
}
const ret = (id: string, orderId: string, status = "PENDING", externalId: string | null = orderId): Ret => ({
  id,
  order_id: `SHP ${orderId}`,
  external_id: externalId,
  internal_status: status,
  name: `#${orderId}`,
});
const shipments = () => q(`SELECT submission_id, order_id, method, amphora_return_id, amphora_external_id FROM return_shipments ORDER BY submission_id`);

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  Object.assign(amphora, { byName: [], byId: [], nameCalls: [], idCalls: [] });
});

describe("backfill-amphora-return-ids", () => {
  it("one live record, confirmed by id: writes the shipment row from the submission's own data; the cancel then finds it", async () => {
    await legacy(1, "100", "SELF");
    amphora.byName = amphora.byId = [ret("RET 1", "100")];

    const dry = await backfillAmphoraReturnIds(mint, { write: false });
    expect(dry.outcomes).toEqual([expect.objectContaining({ kind: "would-write", returnId: "RET 1" })]);
    expect(await shipments()).toEqual([]);

    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.outcomes).toEqual([expect.objectContaining({ kind: "written", returnId: "RET 1" })]);
    expect(await shipments()).toEqual([
      { submission_id: sub(1), order_id: "100", method: "SELF", amphora_return_id: "RET 1", amphora_external_id: null },
    ]);
    expect(amphora.nameCalls).toEqual([["#100"], ["#100"]]);
    expect(amphora.idCalls).toEqual([["RET 1"], ["RET 1"]]);
    // What G1 is for: the cancellation now acts on the stored id.
    expect((await storedAmphoraReturns(vid("100"), [sub(1)])).get(sub(1))).toEqual({ kind: "stored", returnId: "RET 1" });
  });

  it("zero live records (none, or only finished ones): writes nothing, lists it for ops", async () => {
    await legacy(1, "100", "CORREOS");
    await legacy(2, "200");
    amphora.byName = amphora.byId = [ret("SHP 200", "200", "FINISHED")];
    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.outcomes.map((o) => o.kind)).toEqual(["ops", "ops"]);
    expect(out.outcomes.map((o) => (o as any).why)).toEqual([
      "Amphora has no live return of ours for this order",
      "Amphora has no live return of ours for this order",
    ]);
    expect(await shipments()).toEqual([]);
  });

  it("H1 (i): our RET plus Amphora's SHP shadow (external_id null): the shadow is not ours — RET is written", async () => {
    await legacy(1, "100");
    amphora.byName = amphora.byId = [ret("RET 1", "100", "APROVED"), ret("SHP 100", "100", "PENDING", null)];
    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.outcomes).toEqual([expect.objectContaining({ kind: "written", returnId: "RET 1" })]);
    expect(amphora.idCalls).toEqual([["RET 1"]]); // the shadow is not even confirmed
    expect(await shipments()).toEqual([
      { submission_id: sub(1), order_id: "100", method: "AMPHORA", amphora_return_id: "RET 1", amphora_external_id: null },
    ]);
  });

  it("H1 (ii): two live records carrying our external_id: writes nothing, lists both for ops", async () => {
    await legacy(1, "100");
    amphora.byName = amphora.byId = [ret("RET 1", "100", "APROVED"), ret("RET 2", "100", "PENDING"), ret("SHP 100", "100", "PENDING", null)];
    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.outcomes).toEqual([
      expect.objectContaining({ kind: "ops", why: "Amphora has 2 live returns of ours for this order", returnIds: [
        "RET 1 (APROVED, external_id 100)",
        "RET 2 (PENDING, external_id 100)",
      ] }),
    ]);
    expect(await shipments()).toEqual([]);
  });

  it("only a shadow (external_id null) for the order: not ours — zero, for ops", async () => {
    await legacy(1, "100");
    amphora.byName = amphora.byId = [ret("SHP 100", "100", "PENDING", null)];
    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.outcomes).toEqual([expect.objectContaining({ kind: "ops", why: "Amphora has no live return of ours for this order" })]);
    expect(await shipments()).toEqual([]);
  });

  it("stale by name, cancelled by id: the by-id read decides — nothing written", async () => {
    await legacy(1, "100");
    amphora.byName = [ret("RET 1", "100", "PENDING")];
    amphora.byId = []; // cancelled: gone from the API
    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.outcomes).toEqual([
      expect.objectContaining({ kind: "ops", why: "the order-name view showed RET 1 (PENDING), the by-id read confirms none live" }),
    ]);
    expect(await shipments()).toEqual([]);

    // And finished by id although the name view still says PENDING: not live either.
    amphora.byId = [ret("RET 1", "100", "FINISHED")];
    expect((await backfillAmphoraReturnIds(mint, { write: true })).outcomes.map((o) => o.kind)).toEqual(["ops"]);
    expect(await shipments()).toEqual([]);
  });

  it("rerun: a no-op — the written submission has left the scope, nothing is read or written again", async () => {
    await legacy(1, "100");
    amphora.byName = amphora.byId = [ret("RET 1", "100")];
    await backfillAmphoraReturnIds(mint, { write: true });
    const before = await shipments();
    amphora.nameCalls = [];
    amphora.idCalls = [];

    const again = await backfillAmphoraReturnIds(mint, { write: true });
    expect(again).toEqual({ candidates: 0, outcomes: [] });
    expect(amphora.nameCalls).toEqual([]);
    expect(await shipments()).toEqual(before);
  });

  it("scope: only accepted, unsettled, shipment-less submissions; a lane no shipment can carry goes to ops", async () => {
    await legacy(1, "100", "AMPHORA", "reconciled");
    await legacy(2, "200", "AMPHORA", "cancelled");
    await legacy(3, "300", "LEGACY");
    await legacy(4, "400");
    // Settlement already acting on it: a cancellation refuses it, so it is out of scope.
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, request)
             VALUES (gen_random_uuid(), $1, 'process_refund', $2, '{}'::jsonb)`, [sub(4), `money:${sub(4)}:1`]);
    amphora.byName = amphora.byId = [ret("RET 1", "100"), ret("RET 2", "200"), ret("RET 4", "400")];
    const out = await backfillAmphoraReturnIds(mint, { write: true });
    expect(out.candidates).toBe(1);
    expect(out.outcomes).toEqual([
      expect.objectContaining({ kind: "ops", why: 'its lane "LEGACY" is not one a shipment can carry (CORREOS, AMPHORA, SELF)' }),
    ]);
    expect(await shipments()).toEqual([]);
  });

  it("a backfilled shipment is never picked up by lifecycle recovery (no processing_at, no effects)", async () => {
    await legacy(1, "100", "SELF");
    amphora.byName = amphora.byId = [ret("RET 1", "100")];
    await backfillAmphoraReturnIds(mint, { write: true });
    const { lifecycleCandidates } = await import("@/lib/lifecycle/recovery");
    expect(await lifecycleCandidates(50)).toEqual([]);
  });
});
