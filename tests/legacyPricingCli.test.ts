import { beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { sys } from "./support/verified";

// Rev 5 R5-1 (F-B8-1): the cutover CLI's record phase with the REAL legacy
// terms and the REAL entry-point pricing inputs (lib/parcels/providers.ts
// loadLegacyDeps: the uncached fee table from the database, the catalogue
// once). `next/cache` is NOT mocked: the app's `getFeeTable` (unstable_cache)
// throws here exactly as it threw under the cutover CLI in rehearsal 1, so a
// writer still wired to it fails this test. Shopify is faked only at its
// boundaries: the catalogue read (`getProducts`) and the return read by id.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
let env = settlementDatabase({ through: "0018" });
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);
const shopify = vi.hoisted(() => ({ catalogue: [] as any[], catalogueReads: 0, catalogueFails: false }));
vi.mock("@/db/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/queries")>()),
  getProducts: async () => {
    shopify.catalogueReads += 1;
    if (shopify.catalogueFails) throw new Error("HTTP error! status: 503");
    return shopify.catalogue;
  },
}));
const RET = "gid://shopify/Return/200";
const RLI = (id: number) => `gid://shopify/ReturnLineItem/${id}`;
vi.mock("@/lib/settlement/facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settlement/facts")>()),
  readReturnFacts: async (returnGid: string) => ({
    ok: true as const,
    value: {
      returnGid, status: "OPEN", hasExchangeLineItems: false,
      returnLines: new Map([[RLI(21), { quantity: 1, processedQuantity: 0 }], [RLI(22), { quantity: 1, processedQuantity: 0 }]]),
      reverseByFulfillment: new Map(),
      fulfillmentByReturnLine: new Map([[RLI(21), "gid://shopify/FulfillmentLineItem/21"], [RLI(22), "gid://shopify/FulfillmentLineItem/22"]]),
      orderGid: "gid://shopify/Order/200", customerGid: null, presentment: null,
    },
  }),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

async function providers() {
  const { loadLegacyDeps } = await import("@/lib/parcels/providers");
  return {
    orderReturns: async () => ({
      ok: true as const,
      returns: [{ id: RET, status: "OPEN", lines: [21, 22].map((id) => ({ returnLineItemId: RLI(id), quantity: 1, sku: `SKU-${id}` })) }],
    }),
    amphoraByOrderNames: async () => [],
    amphoraByIds: async () => [],
    paymentIntent: async () => ({ ok: false as const, error: "not read here" }),
    legacyDeps: loadLegacyDeps,
  };
}
const cli = async (...argv: string[]) =>
  (await import("@/lib/parcels/cutoverRegistrationsCli")).runCutoverRegistrations(argv, sys as any, await providers());

async function seed(action: string, newVariant: string | null) {
  await q(`INSERT INTO orders (id, order_number, shipping_country) VALUES ('200', '#200', 'ES')`);
  for (const id of [21, 22]) {
    await q(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed,
         action, confirmed, return_id, return_line_item_id, refunded, credit, new_variant_id)
       VALUES ($1, '200', $2, '9', 't', 'M', '91', '50.00', 1, false, $3, true, $4, $5, false, false, $6)`,
      [id, `li-${id}`, action, RET, RLI(id), newVariant]
    );
  }
  // Two bands: the parcel's weight picks the first it fits (db/fees.ts sorts them).
  await q(`INSERT INTO shipping_fees (country_code, max_grams, return_fee_cents, exchange_fee_cents) VALUES
           ('ES', 100000, 495, 0), ('*', 100000, 1200, 0)`);
}

async function decide() {
  const { recordParcelDecision } = await import("@/lib/parcels/legacyParcel");
  return recordParcelDecision(sys as any, {
    orderId: "200",
    payload: { returns: [RET], method: "CORREOS", amphoraReturnId: null, labelId: null },
    decidedBy: "b8-test",
    evidence: { test: true },
  });
}

beforeEach(async () => {
  env = settlementDatabase({ through: "0018" });
  await env.ready;
  shopify.catalogue = [];
  shopify.catalogueReads = 0;
  shopify.catalogueFails = false;
});

describe("Rev 5 R5-1: the cutover CLI prices a legacy parcel with the real terms and the entry point's inputs", () => {
  it("the app's Next-cached fee reader cannot run here (what rehearsal 1 hit)", async () => {
    const { getFeeTable } = await import("@/db/fees");
    await expect(getFeeTable()).rejects.toThrow(/incrementalCache missing/);
  });

  it("records the parcel; the submission's fee is the database's fee row for the order's country, read once", async () => {
    await seed("DEVOLUCIÓN", null);
    expect((await cli("--phase", "import", "--write")).exitCode).toBe(0);
    await decide();
    const run = await cli("--phase", "record", "--write");
    expect(run.report.decisions.map((d) => d.kind)).toEqual(["recorded"]);
    expect(run.exitCode).toBe(0);
    expect(await q(`SELECT provenance, state, charged_fee_cents, returned_value_cents FROM return_submissions`)).toEqual([
      { provenance: "legacy", state: "accepted", charged_fee_cents: 495, returned_value_cents: 10000 },
    ]);
    expect(shopify.catalogueReads).toBe(1);
  });

  it("an exchange whose replacement is not in the catalogue read is HELD, never priced; the record exits 1", async () => {
    await seed("CAMBIO", "gid://shopify/ProductVariant/777");
    expect((await cli("--phase", "import", "--write")).exitCode).toBe(0);
    await decide();
    const run = await cli("--phase", "record", "--write");
    expect(run.report.decisions.map((d) => [d.kind, d.reason])).toEqual([["held", "valuation-incomplete:21,22"]]);
    expect(run.exitCode).toBe(1);
    expect(await q(`SELECT count(*)::int AS n FROM return_submissions`)).toEqual([{ n: 0 }]);
  });

  it("a catalogue that cannot be read refuses the run before any decision", async () => {
    await seed("DEVOLUCIÓN", null);
    expect((await cli("--phase", "import", "--write")).exitCode).toBe(0);
    await decide();
    shopify.catalogueFails = true;
    await expect(cli("--phase", "record", "--write")).rejects.toThrow(/legacy pricing input unreadable \(catalogue\)/);
    expect(await q(`SELECT count(*)::int AS n FROM parcel_registrations`)).toEqual([{ n: 0 }]);
  });
});
