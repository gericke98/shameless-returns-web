import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { configureShopify } from "./support/serviceEnv";

// Review section 4: manual-dry (`?dry=1`) writes and sends nothing across the
// WHOLE dependency chain — the real route, the real complete listing reader,
// the real preview, the real admission reads (persisted, and the DB-only D4
// refusal of a legacy basket), the real ledger on PGlite, and the real ops-alert outbox writer.
// Only the external transports are mocked: Amphora HTTP, Shopify GraphQL and
// batch reads, Amphora stock, and the alert email. Every table is snapshotted
// before and after; Shopify must see queries only; the cached fee reader
// (Next's unstable_cache, which WRITES on a miss) must never be called.

configureShopify();
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  })
);

const calls = vi.hoisted(() => ({
  graphql: [] as Array<{ kind: "query" | "mutation"; name: string }>,
  getFeeTable: 0,
  readFeeTable: 0,
  alertOps: 0,
  amphora: [] as string[],
  listing: [] as any[],
}));

vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return {
    default: {
      ...actual,
      request: async (config: any) => {
        calls.amphora.push(String(config.method ?? "get").toLowerCase());
        return { data: { return_orders: calls.listing, next_url: null } };
      },
    },
  };
});
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string, variables: any) => {
      const [, kind, name] = /(query|mutation) (\w+)/.exec(query)!;
      calls.graphql.push({ kind: kind as "query" | "mutation", name });
      if (name !== "SettlementAdmissionReturn") return { kind: "no-answer", error: "timeout" };
      return { kind: "answer", body: shopifyReturnAnswer(String(variables.id)) };
    },
  };
});
vi.mock("@/db/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/queries")>();
  return {
    ...actual,
    // Shopify batch reads: transports, mocked.
    getReturnStatusesByIds: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "OPEN"])),
    getVariantSkusByIds: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "SKU-V"])),
    getProducts: async () => [],
  };
});
vi.mock("@/db/fees", () => ({
  readFeeTable: async () => {
    calls.readFeeTable += 1;
    return {};
  },
  getFeeTable: async () => {
    calls.getFeeTable += 1;
    return {};
  },
}));
const stock = vi.hoisted(() => ({ available: {} as Record<string, number>, failure: null as import("@/lib/stockCoverage").StockFailure | null, reads: 0 }));
vi.mock("@/lib/server/amphoraStock", async () => (await import("./support/amphoraStockMock")).amphoraStockModule(stock));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async () => {
    calls.alertOps += 1;
  },
}));

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

/** Shopify's answer for a return: one return per order, its lines by return line item. */
const returns: Record<string, { orderId: string; lines: Array<{ po: number; rli: string }> }> = {};
function shopifyReturnAnswer(returnId: string) {
  const r = returns[returnId];
  if (!r) return { data: { return: null } };
  return {
    data: {
      return: {
        id: returnId,
        status: "OPEN",
        exchangeLineItems: { nodes: [] },
        returnLineItems: {
          pageInfo: { hasNextPage: false },
          nodes: r.lines.map((l) => ({ id: l.rli, quantity: 1, processedQuantity: 0, fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${l.po}` } })),
        },
        reverseFulfillmentOrders: {
          pageInfo: { hasNextPage: false },
          nodes: [{
            lineItems: {
              pageInfo: { hasNextPage: false },
              nodes: r.lines.map((l) => ({
                id: `gid://shopify/ReverseFulfillmentOrderLineItem/${l.po}`,
                totalQuantity: 1,
                fulfillmentLineItem: { id: `gid://shopify/FulfillmentLineItem/${l.po}` },
              })),
            },
          }],
        },
        order: { id: `gid://shopify/Order/${r.orderId}`, customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
      },
    },
  };
}

const listed = (orderId: string, received: number, over: Record<string, unknown> = {}) => ({
  id: `RET ${orderId}1`, order_id: `SHP ${orderId}`, name: `#${orderId}`, external_id: orderId,
  internal_status: "RECEIVED",
  time: null, time_approved: null, time_received: "2026-08-17T12:56:05", time_processed: null, time_carrier_delivered: null,
  carrier: null, carrier_number: null, carrier_url: null,
  items: [{ sku: "SKU-V", product_id: null, quantity: String(received), quantity_received: String(received) }],
  ...over,
});

/** Every table the chain could write, in full. */
async function snapshot() {
  const tables = [
    "orders", "productsorder", "return_submissions", "submission_lines", "settlement_operations",
    "settlement_holds", "ops_alerts", "replacement_lines", "hold_draft_releases", "command_keys",
  ];
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    // Only a table the harness genuinely lacks is skipped, and it is named so;
    // any other failure of the read fails the test.
    const [{ present }] = await q(`SELECT to_regclass($1) IS NOT NULL AS present`, [t]);
    out[t] = present ? await q(`SELECT * FROM ${t} ORDER BY 1`) : "(no such table in the harness)";
  }
  return JSON.stringify(out);
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  for (const k of Object.keys(returns)) delete returns[k];
  calls.graphql.length = 0;
  calls.amphora.length = 0;
  calls.getFeeTable = 0;
  calls.readFeeTable = 0;
  calls.alertOps = 0;
  (await import("./support/amphoraStockMock")).resetStock(stock);
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.stubEnv("AUTO_APPROVE_ENABLED", "true"); // even ARMED, ?dry=1 is the manual dry run
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/prod-integrations-api");
});
afterEach(() => vi.unstubAllEnvs());

describe("auto-approve manual-dry — the whole chain writes and sends nothing (review section 4)", () => {
  it("persisted and prospective-legacy admissions, a conflict, real ledger reads: no row changes, no mutation, no cached fee read, no alert", async () => {
    // Order 100: an accepted submission (persisted admission).
    const s = await seedSubmission(env.pg, { orderId: "100", lines: [line(1)] });
    returns["gid://shopify/Return/1"] = { orderId: "100", lines: [{ po: 1, rli: String(line(1).returnLineItemId) }] };
    // Order 300: two confirmed rows with no submission (a legacy basket with no approved terms).
    await q(`INSERT INTO orders (id, order_number, shipping_country, email) VALUES ('300', '#300', 'Spain', 'c@example.test')`);
    for (const po of [31, 32]) {
      await q(
        `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
           changed, action, confirmed, refunded, return_id, return_line_item_id, transaction_id, credit)
         VALUES ($1, '300', $2, 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, false, 'gid://shopify/Return/2',
                 $3, 'gid://shopify/OrderTransaction/7', true)`,
        [po, String(7000 + po), `gid://shopify/ReturnLineItem/${po}`]
      );
    }
    returns["gid://shopify/Return/2"] = {
      orderId: "300",
      lines: [31, 32].map((po) => ({ po, rli: `gid://shopify/ReturnLineItem/${po}` })),
    };
    // Order 999: two records we created for one order — a conflict auto-approve reports.
    calls.listing = [
      listed("100", 1),
      listed("300", 2),
      listed("999", 1),
      listed("999", 1, { id: "RET 9992" }),
    ];
    const before = await snapshot();

    const { GET } = await import("@/app/api/cron/auto-approve/route");
    const res = await GET(new Request("https://x.test/api/cron/auto-approve?dry=1", { headers: { authorization: "Bearer s3cret" } }));
    const body = await res.json();

    // The chain really ran: the persisted submission planned, the legacy
    // basket is held legacy-unapproved (D4 = A), and the conflict is listed.
    expect(res.status).toBe(200);
    expect(body.mode).toBe("manual-dry");
    const outcomes = body.orders.map((o: any) => [o.orderId, o.error, o.submissions.map((x: any) => [x.source, x.outcome, x.submissionId, x.heldReason])]);
    expect(outcomes).toEqual([
      ["100", null, [["persisted", "plan", s.id, null]]],
      ["300", null, [["prospective-legacy", "held", null, "legacy-unapproved"]]],
    ]);
    expect(body.conflictsWouldAlert).toEqual([expect.objectContaining({ amphoraId: "SHP 999" })]);
    // The held legacy basket made no Shopify read: only order 100's return was asked.
    expect(calls.graphql.filter((c) => c.name === "SettlementAdmissionReturn")).toHaveLength(1);
    // Admission reads no fee table at all any more.
    expect(calls.readFeeTable).toBe(0);

    // Nothing written, sent or cached.
    expect(await snapshot()).toBe(before);
    expect(calls.graphql.filter((c) => c.kind === "mutation")).toEqual([]);
    expect(calls.amphora.every((m) => m === "get")).toBe(true);
    expect(calls.getFeeTable).toBe(0);
    expect(calls.alertOps).toBe(0);
  });
});

describe("D4 = A: the armed lookup of a legacy row reads nothing outside the database (plan rev 4.3 #8)", () => {
  it("submissionForRow holds it legacy-unapproved with no fee table read (cached or not) and no Shopify read", async () => {
    await q(`INSERT INTO orders (id, order_number, shipping_country, email) VALUES ('300', '#300', 'Spain', 'c@example.test')`);
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity,
         changed, action, confirmed, refunded, return_id, return_line_item_id, transaction_id, credit)
       VALUES (31, '300', '7031', 'p', 't', 'M', 'v', '50.00', 1, false, 'DEVOLUCIÓN', true, false, 'gid://shopify/Return/2',
               'gid://shopify/ReturnLineItem/31', 'gid://shopify/OrderTransaction/7', true)`
    );
    returns["gid://shopify/Return/2"] = { orderId: "300", lines: [{ po: 31, rli: "gid://shopify/ReturnLineItem/31" }] };
    const { submissionForRow } = await import("@/lib/settlement/legacy");
    const { vid } = await import("./support/verified");
    const before = await snapshot();
    expect(await submissionForRow(vid("300"), 31)).toEqual({ ok: false, held: "legacy-unapproved" });
    expect(calls.readFeeTable).toBe(0);
    expect(calls.getFeeTable).toBe(0);
    expect(calls.graphql).toEqual([]);
    expect(await snapshot()).toBe(before);
  });
});

describe("a multi-line credit submission crossing the cap: the real planner's capped forecast is what the armed run writes (Codex)", () => {
  it("cap 2 of 3 credit lines: forecast and armed ledger hold the same operations, the card covering exactly rows 1 and 2", async () => {
    const lines = [line(1, { payCents: 1000 }), line(2, { payCents: 2000 }), line(3, { payCents: 4000 })];
    const s = await seedSubmission(env.pg, { orderId: "100", lines, tender: "credit" });
    returns["gid://shopify/Return/1"] = { orderId: "100", lines: lines.map((l) => ({ po: l.productsorderId, rli: String(l.returnLineItemId) })) };
    calls.listing = [listed("100", 3)];
    vi.stubEnv("AUTO_APPROVE_MAX_PER_RUN", "2");
    const { GET } = await import("@/app/api/cron/auto-approve/route");
    const auth = { headers: { authorization: "Bearer s3cret" } };

    // The forecast, from the real planner on the real ledger.
    const dry = await (await GET(new Request("https://x.test/api/cron/auto-approve?dry=1", auth))).json();
    expect(dry.forecast).toMatchObject({ cap: 2, capped: true, lines: 2, notReached: [{ orderId: "100", rows: [3] }] });
    expect(dry.forecast.admissions.map((a: any) => [a.requested, a.submission.submissionId, a.submission.expanded])).toEqual([[[1, 2], s.id, [1, 2]]]);
    const forecastOps = dry.forecast.admissions.flatMap((a: any) => a.submission.newOps);
    expect(forecastOps.filter((o: any) => o.kind === "gift_card").map((o: any) => [o.members, o.amountCents])).toEqual([[[1, 2], 3000]]);

    // The armed run, with the same cap, writes exactly those operations.
    vi.spyOn(console, "error").mockImplementation(() => {});
    await GET(new Request("https://x.test/api/cron/auto-approve", auth));
    const { correlationKeyOf } = await import("@/lib/server/autoApprovePreview");
    const written = await q(`SELECT submission_id, kind, members, amount_cents, currency FROM settlement_operations`);
    const writtenKeys = written.map((o: any) => correlationKeyOf(o.submission_id, o.kind, o.members.map(Number), Number(o.amount_cents), o.currency)).sort();
    expect(writtenKeys).toEqual(forecastOps.map((o: any) => o.correlationKey).sort());
  });
});
