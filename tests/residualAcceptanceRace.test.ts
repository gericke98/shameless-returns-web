import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lockWaiters, pg16Available, startPg16 } from "./support/pg16";
import { sys } from "./support/verified";
import { censusFactsOf, fileOf, publishedRun, rowDecision } from "./support/decisions";

// Rev 7 B3 + Rev 7.1 change 4 on PostgreSQL 16: the residual acceptance
// (recordApprovedLegacySubmission) and a row disposition take the SAME locks
// in the same order — the order row, then the frozen holders, their
// submissions and shipments, the parcel, the rows — and each re-checks under
// them. Whichever commits first wins; the other refuses, typed, nothing
// half-written. A registration cancelled meanwhile refuses the acceptance.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let active: any;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any[]) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);
const answers: Record<string, (variables: any) => any> = {};
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      const answer = answers[name];
      return answer ? { kind: "answer", body: await answer(variables) } : { kind: "no-answer", error: "timeout" };
    },
  };
});
vi.mock("@/lib/server/opsAlertOutbox", () => ({ enqueueOpsAlerts: async () => ({ failed: 0 }), enqueueOpsAlert: async () => true }));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id.split("/").pop()!, `SKU-R${id.split("/").pop()}`]));
  const readVariantSkus = async (ids: readonly string[]) => ({ ok: true as const, skus: await variantSkus(ids) });
  return { variantSkus, readVariantSkus };
});

const RETURN = "gid://shopify/Return/9";
const PARCEL = "22222222-2222-4222-8222-000000000100";

function shopify(ids: number[]) {
  answers.SettlementAdmissionReturn = () => ({
    data: {
      return: {
        id: RETURN,
        status: "CLOSED",
        exchangeLineItems: { nodes: [] },
        returnLineItems: {
          pageInfo: { hasNextPage: false },
          nodes: ids.map((id) => ({
            id: `gid://shopify/ReturnLineItem/${id}`,
            quantity: 1,
            processedQuantity: 1,
            fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${id}` },
          })),
        },
        reverseFulfillmentOrders: { pageInfo: { hasNextPage: false }, nodes: [] },
        order: { id: "gid://shopify/Order/100", customer: { id: "gid://shopify/Customer/1" }, totalPriceSet: null },
      },
    },
  });
  answers.SettlementAdmissionPayingOrder = () => ({
    data: {
      order: {
        id: "gid://shopify/Order/100",
        totalPriceSet: null,
        transactions: [
          { id: "gid://shopify/OrderTransaction/7", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: { shopMoney: { amount: "50.00" } } },
        ],
      },
    },
  });
}

describe.skipIf(!pg16Available)("B3 / change 4: residual acceptance vs row disposition on PostgreSQL 16", () => {
  let pg16: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    pg16 = await startPg16();
    active = pg16;
    // Both writers loaded before any race: `inOrder` needs each to reach the order lock within its wait.
    await import("@/lib/settlement/legacy");
    await import("@/lib/parcels/dispositions");
  }, 60_000);
  afterAll(async () => {
    await pg16?.stop();
  });
  const q = async (text: string, params: any[] = []) => (await pg16.pool.query(text, params)).rows;

  /** Row 20 of order 100: confirmed, settled (refunded), in one decided legacy parcel, unowned. */
  beforeEach(async () => {
    await pg16.reset();
    shopify([20]);
    await q(`INSERT INTO orders (id, order_number) VALUES ('100', '#100')`);
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price,
         quantity, changed, action, confirmed, return_id, return_line_item_id, transaction_id, refunded, credit)
       VALUES (20, '100', '720', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, $1, 'gid://shopify/ReturnLineItem/20',
               'gid://shopify/OrderTransaction/7', true, false)`,
      [RETURN]
    );
    await q(`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
             VALUES ($1, '100', '{"returns": [], "method": "AMPHORA"}'::jsonb, 'santi', '{}'::jsonb)`, [PARCEL]);
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, decision_id, amphora_return_id, status)
             VALUES ('es', 'order-record', $1, '100', 'legacy', $1, 'RET 100', 'FINISHED')`, [PARCEL]);
    await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
               shopify_return_line_item_id, sku, quantity, source)
             VALUES ($1, 'live', '100', 20, NULL, 'gid://shopify/ReturnLineItem/20', 'SKU-20', 1, 'shopify_return_manifest')`, [PARCEL]);
    // Rev 7 B4: the published census the disposition is decided on (outside the race).
    await publishedRun(pg16.pool as any);
  });

  /** Hold order 100's row, start `first`, wait until it waits, start `second`, wait until it waits, release: the lock queue runs them in that order. */
  async function inOrder<A, B>(first: () => Promise<A>, second: () => Promise<B>) {
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const a = first();
    await lockWaiters(pg16.pool as any, 1);
    const b = second();
    await lockWaiters(pg16.pool as any, 2);
    await holder.query("COMMIT");
    holder.release();
    return [await a, await b] as const;
  }
  const accept = async () =>
    (await import("@/lib/settlement/legacy")).recordApprovedLegacySubmission(sys as any, [
      { productsorderId: 20, basis: "unpaid", amountCents: 3000, capCents: 5000, approvedBy: "santi" },
    ]);
  const dispose = async (disposition = "no-payment-decided") => {
    const { dispose } = await import("@/lib/parcels/dispositions");
    return (await dispose(sys as any, fileOf(await rowDecision(pg16.pool as any, 20, disposition)), { write: true }))[0];
  };
  const disposeAs = (disposition: string) => dispose(disposition);

  // F-R5-2: the same serialization for every terminal row disposition.
  it.each(["no-payment-decided", "paid-outside"])("acceptance first: the disposition (%s) is refused (the row is now owned); one owner, no disposition", async (disposition) => {
    const dispose = () => disposeAs(disposition);
    const [accepted, disposed] = await inOrder(accept, dispose);
    expect(accepted).toMatchObject({ ok: true });
    // The disposition froze the row's holders before the acceptance committed: its
    // membership assertion refuses, nothing written; run again, the owner refuses it.
    expect(disposed.result).toMatch(/^refused: membership-changed/);
    expect((await dispose()).result).toBe("refused: row-held-by-live-submission:20");
    expect(await q(`SELECT count(*)::int AS n FROM line_dispositions`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT submission_id IS NOT NULL AS owned FROM parcel_lines WHERE productsorder_id = 20`)).toEqual([{ owned: true }]);
  }, 30_000);

  it.each(["no-payment-decided", "paid-outside"])("disposition first (%s): the acceptance is refused under the locks, and writes nothing (no submission, decision or approval)", async (disposition) => {
    const [disposed, accepted] = await inOrder(() => disposeAs(disposition), accept);
    expect(disposed.refused).toEqual([]);
    expect(accepted).toEqual({ ok: false, held: "row-disposed:20" });
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_decisions WHERE payload ->> 'kind' = 'approval'`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 0 }]);
  }, 30_000);

  // F-R5-2: a row disposed paid-outside (a hand refund, #312201 row 1189: refunded, and admitted by the published
  // census) is never paid again — the approval writer refuses any disposition, whatever its value.
  it("F-R5-2: a refunded row the published census admits, disposed paid-outside, refuses the approval naming that run (row-disposed), nothing written", async () => {
    const { recordResidualCensusRun, publishResidualCensus } = await import("@/lib/parcels/cutover");
    const run = await recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, [
      { productsorderId: 20, orderId: "100", admits: true, basis: "unpaid", capCents: 5000, cls: "unpaid", reason: null, facts: await censusFactsOf(q, 20) },
    ]);
    expect(await publishResidualCensus(sys as any, run)).toEqual({ ok: true });
    expect(await q(`SELECT refunded FROM productsorder WHERE id = 20`)).toEqual([{ refunded: true }]);
    const { dispose: disposeFile } = await import("@/lib/parcels/dispositions");
    const d = await rowDecision(pg16.pool as any, 20, "paid-outside", { facts: { refund: "gid://shopify/Refund/1" } });
    expect(d.census_run_id).toBe(run);
    expect((await disposeFile(sys as any, fileOf(d), { write: true }))[0].result).toBe("disposed row 20 as paid-outside");
    const approved = await (await import("@/lib/settlement/legacy")).recordApprovedLegacySubmission(sys as any, [
      { productsorderId: 20, basis: "unpaid", amountCents: 3000, capCents: 5000, approvedBy: "santi", censusRunId: run },
    ]);
    expect(approved).toEqual({ ok: false, held: "row-disposed:20" });
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_decisions WHERE payload ->> 'kind' = 'approval'`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 0 }]);
  }, 30_000);

  it("a parcel cancelled after the acceptance read it refuses the acceptance (parcel-changed), nothing written", async () => {
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const p = accept();
    await lockWaiters(pg16.pool as any, 1);
    await holder.query(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [PARCEL]);
    await holder.query("COMMIT");
    holder.release();
    expect(await p).toEqual({ ok: false, held: `parcel-changed:${PARCEL}:20` });
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
  }, 30_000);

  it("P1-2: the census comparison runs UNDER the acceptance's locks — a row fact that changes while it waits refuses it (census-changed), nothing written", async () => {
    // A real admitting census run over row 20 (the real writer: script-stated facts, persisted facts computed at insert).
    const { recordResidualCensusRun, publishResidualCensus } = await import("@/lib/parcels/cutover");
    const run = await recordResidualCensusRun(sys as any, { operator: "santi", orderId: null }, [
      { productsorderId: 20, orderId: "100", admits: true, basis: "unpaid", capCents: 5000, cls: "unpaid", reason: null, facts: await censusFactsOf(q, 20) },
    ]);
    expect(await publishResidualCensus(sys as any, run)).toEqual({ ok: true });
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = '100' FOR UPDATE`);
    const p = (await import("@/lib/settlement/legacy")).recordApprovedLegacySubmission(sys as any, [
      { productsorderId: 20, basis: "unpaid", amountCents: 3000, capCents: 5000, approvedBy: "santi", censusRunId: run },
    ]);
    await lockWaiters(pg16.pool as any, 1);
    // An operator's effect decision binds a refund to the row while the acceptance waits.
    await holder.query(`INSERT INTO reconciliation_effect_decisions (effect_id, verdict, productsorder_id, decided_by, evidence)
                        VALUES ('gid://shopify/Refund/1', 'binds', 20, 'santi', 'x')`);
    await holder.query("COMMIT");
    holder.release();
    expect(await p).toEqual({ ok: false, held: "census-changed:20" });
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_approvals`)).toEqual([{ n: 0 }]);
  }, 30_000);

});
