import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StockFailure } from "@/lib/stockCoverage";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// Exchange reservation plan R2-6: the cutover backfill — per SKU, in
// accepted_at order, a hold only for lines Amphora's available covers; the
// rest a short hold released at once and alerted; dry run writes nothing.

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
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));
const skus = vi.hoisted(() => ({ missing: new Set<string>() }));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = async (ids: readonly string[]) =>
    Object.fromEntries(ids.filter((id) => !skus.missing.has(id)).map((id) => [id, `gid://shopify/ProductVariant/${id}`]));
  // Rev 5 R5-2a: replacementsOf reads the typed form; a throw of the fake is the read failure.
  const readVariantSkus = async (ids: readonly string[]) => {
    try {
      return { ok: true as const, skus: await (variantSkus as any)(ids) };
    } catch (error: any) {
      return { ok: false as const, error: String(error?.message ?? error) };
    }
  };
  return { variantSkus, readVariantSkus };
});

import { planBackfill, writeBackfill } from "@/lib/stockHolds/backfill";
import { systemTarget } from "@/lib/server/identity";

const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
const V = "gid://shopify/ProductVariant/11";
const exchange = (po: number) => line(po, { action: "CAMBIO", newVariantId: V, payCents: 0 });
const mint = (orderId: string) => systemTarget(orderId, "test");

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  (await import("./support/amphoraStockMock")).resetStock(stock);
  skus.missing.clear();
});

describe("R2-6 backfill", () => {
  it("holds in accepted_at order while Amphora covers; the later one is short, released at once and alerted", async () => {
    const later = await seedSubmission(env.pg, { orderId: "200", lines: [exchange(2)] });
    const first = await seedSubmission(env.pg, { orderId: "100", lines: [exchange(1)] });
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-20T10:00:00Z' WHERE id = $1`, [first.id]);
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-21T10:00:00Z' WHERE id = $1`, [later.id]);
    stock.available[V] = 1;
    const plan = await planBackfill();
    expect(plan).toMatchObject({
      ok: true,
      decisions: [
        { verdict: "hold", line: { submissionId: first.id, productsorderId: 1 } },
        { verdict: "short", line: { submissionId: later.id, productsorderId: 2 }, available: 0 },
      ],
    });
    // Dry run: nothing written.
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);

    const out = await writeBackfill(mint, (plan as any).decisions);
    expect(out.held).toEqual([`${first.id}:1`]);
    expect(await q(`SELECT submission_id, state, release_reason FROM amphora_stock_holds ORDER BY created_at`)).toEqual([
      { submission_id: first.id, state: "requested", release_reason: null },
      { submission_id: later.id, state: "released", release_reason: "short" },
    ]);
    // The held one goes through the effect engine: its reserve, undispatched (recovery sends it).
    expect(await q(`SELECT kind, state FROM shipment_effects WHERE stock_hold_id IS NOT NULL`)).toEqual([{ kind: "amphora_reserve", state: "undispatched" }]);
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r) => r.dedupe_key)).toEqual([`stock-hold-short:${out.short[0]}`]);
    // Again: nothing more to do.
    expect(await planBackfill()).toEqual({ ok: true, decisions: [] });
  });

  it("units already sent and not yet allocated count against what is left", async () => {
    const a = await seedSubmission(env.pg, { orderId: "100", lines: [exchange(1)] });
    stock.available[V] = 1;
    await writeBackfill(mint, ((await planBackfill()) as any).decisions);
    const b = await seedSubmission(env.pg, { orderId: "200", lines: [exchange(2)] });
    expect(await planBackfill()).toMatchObject({ ok: true, decisions: [{ verdict: "short", line: { submissionId: b.id } }] });
    void a;
  });

  it("a replacement with no SKU is not held (alerted); Amphora unreadable writes nothing", async () => {
    await seedSubmission(env.pg, { orderId: "100", lines: [exchange(1)] });
    skus.missing.add("11");
    const plan = await planBackfill();
    expect(plan).toMatchObject({ ok: true, decisions: [{ verdict: "no-sku" }] });
    await writeBackfill(mint, (plan as any).decisions);
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r) => r.dedupe_key)).toEqual(["stock-hold-no-sku:100:1"]);
    skus.missing.clear();
    stock.failure = { kind: "amphora-http", status: 503 };
    expect(await planBackfill()).toEqual({ ok: false, refusal: { kind: "amphora-unreadable", failure: { kind: "amphora-http", status: 503 } } });
  });

  it("P2-3: earlier open demand — an ADMITTED line with no hold, accepted earlier — is subtracted first", async () => {
    const admitted = await seedSubmission(env.pg, { orderId: "100", lines: [exchange(1)] });
    await q(`UPDATE return_submissions SET holder = 'settlement', holder_since = now(), accepted_at = '2026-11-20T10:00:00Z' WHERE id = $1`, [admitted.id]);
    const later = await seedSubmission(env.pg, { orderId: "200", lines: [exchange(2)] });
    await q(`UPDATE return_submissions SET accepted_at = '2026-11-21T10:00:00Z' WHERE id = $1`, [later.id]);
    stock.available[V] = 1;
    expect(await planBackfill()).toMatchObject({ ok: true, decisions: [{ verdict: "short", line: { submissionId: later.id } }] });
    stock.available[V] = 2;
    expect(await planBackfill()).toMatchObject({ ok: true, decisions: [{ verdict: "hold", line: { submissionId: later.id } }] });
  });

  it("P2-3: a line accepted 83 days ago or more gets no hold (it would expire at once): alerted instead", async () => {
    const s = await seedSubmission(env.pg, { orderId: "100", lines: [exchange(1)] });
    await q(`UPDATE return_submissions SET accepted_at = now() - interval '83 days' WHERE id = $1`, [s.id]);
    const plan = await planBackfill();
    expect(plan).toMatchObject({ ok: true, decisions: [{ verdict: "too-old" }] });
    await writeBackfill(mint, (plan as any).decisions);
    expect(await q(`SELECT count(*)::int AS n FROM amphora_stock_holds`)).toEqual([{ n: 0 }]);
    expect((await q(`SELECT dedupe_key FROM ops_alerts`)).map((r) => r.dedupe_key)).toEqual([`stock-hold-too-old:${s.id}:1`]);
  });

  it("lines that ended, and submissions settlement holds, are not backfilled", async () => {
    const s = await seedSubmission(env.pg, { orderId: "100", lines: [exchange(1)] });
    await q(`UPDATE productsorder SET refunded = true WHERE id = 1`);
    const t = await seedSubmission(env.pg, { orderId: "200", lines: [exchange(2)] });
    await q(`UPDATE return_submissions SET holder = 'settlement', holder_since = now() WHERE id = $1`, [t.id]);
    expect(await planBackfill()).toEqual({ ok: true, decisions: [] });
    void s;
  });
});
