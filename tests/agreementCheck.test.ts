import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FatalError } from "workflow";
import { settlementDatabase } from "./support/settlementDb";

// F4-1 T9.5 (D-T9a): the whole agreement is checked once, before the first
// dispatch; any problem refuses ALL of it, naming the row. Real SQL on
// PGlite; Shopify's two reads (refundable quantities, variant SKUs) faked.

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
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  cache: (fn: unknown) => fn,
}));
const shopify = vi.hoisted(() => ({ refundable: vi.fn(), skus: vi.fn() }));
vi.mock("@/lib/fulfillmentLines", () => ({ refundableQuantities: shopify.refundable }));
vi.mock("@/lib/lifecycle/variantSkus", () => {
  const variantSkus = shopify.skus;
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

import { checkAgreement, MAX_CUSTOMS_LINES } from "@/lib/lifecycle/agreementCheck";
import { systemTarget } from "@/lib/server/identity";
import { insertShipment } from "./support/parcelShipment";

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const scope = { submissionId: SUB, orderId: "100", generation: 1, job: systemTarget("100", "return-lifecycle") };
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const fli = (n: number) => `gid://shopify/FulfillmentLineItem/${n}`;

type Line = { row: number; fli?: string | null; quantity?: number };

/** Order 100 with rows 1..n; the submission agrees `lines`; the shipment plans `kinds`. */
async function seed(opts: { zip?: string; rows?: number; lines: Line[]; kinds: string[] }) {
  const rows = opts.rows ?? opts.lines.length;
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ('100', '#100', 0, 'ana@example.com', 'Ana Ruiz Garcia', 'Calle Mayor 12', $1, 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`,
    [opts.zip ?? "28001"]);
  for (let i = 1; i <= rows; i++) {
    await q(`INSERT INTO productsorder (id, line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
             VALUES ($1, $2, '100', 'P', $3, 'M', $4, '30', 2, false)`, [i, `L${i}`, `TEE ${i}`, String(100 + i)]);
  }
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation)
           VALUES ('es', 'request', $1, '100', 'processing', 'credit', 'CORREOS', 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), 1)`, [SUB]);
  await insertShipment(q, { id: SHIP, submissionId: SUB, orderId: "100", method: "CORREOS" });
  for (const l of opts.lines) {
    await q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, fulfillment_line_item_id,
               quantity, action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
             VALUES ($1, 'processing', $2, $3, $4, $5, 'DEVOLUCIÓN', 0, 0, 0, 0, 0)`,
      [SUB, l.row, `L${l.row}`, l.fli === undefined ? fli(l.row) : l.fli, l.quantity ?? 1]);
  }
  for (const kind of ["shopify_return", ...opts.kinds]) {
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, $2, '')`, [SHIP, kind]);
  }
}

/** Shopify takes back 2 of every line, and every variant has a SKU — unless a case says otherwise. */
const refundableAll = (over: Record<string, number | undefined> = {}) =>
  shopify.refundable.mockImplementation(async (ids: string[]) => {
    const m = new Map<string, number>();
    for (const id of ids) {
      const v = id in over ? over[id] : 2;
      if (v !== undefined) m.set(id, v);
    }
    return m;
  });
const refusal = async () => {
  const thrown = await checkAgreement(scope, SHIP).catch((e) => e);
  expect(FatalError.is(thrown)).toBe(true);
  return String(thrown.message);
};

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  vi.clearAllMocks();
  refundableAll();
  shopify.skus.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, `SKU-${id}`])));
});

describe("checkAgreement (T9.5 a): one refusal per problem, each naming its row", () => {
  it.each([
    {
      name: "a line with no fulfillment line item",
      lines: [{ row: 1 }, { row: 2, fli: null }],
      kinds: [],
      says: /row 2: no fulfillment line item was agreed/,
    },
    {
      name: "two lines on one fulfillment line item",
      lines: [{ row: 1 }, { row: 2, fli: fli(1) }],
      kinds: [],
      says: /row 2: fulfillment line item gid:\/\/shopify\/FulfillmentLineItem\/1 is also row 1's/,
    },
    {
      name: "a line Shopify no longer has",
      lines: [{ row: 1 }, { row: 2 }],
      kinds: [],
      refundable: { [fli(2)]: undefined },
      says: /row 2: Shopify no longer has fulfillment line item/,
    },
    {
      name: "a line already refunded (refundable 0)",
      lines: [{ row: 1 }, { row: 2 }],
      kinds: [],
      refundable: { [fli(2)]: 0 },
      says: /row 2: Shopify will take back 0, the agreement returns 1/,
    },
    {
      name: "a line asking for more than remains",
      lines: [{ row: 1, quantity: 2 }],
      kinds: [],
      refundable: { [fli(1)]: 1 },
      says: /row 1: Shopify will take back 1, the agreement returns 2/,
    },
    {
      name: "a variant with no SKU when Amphora is planned",
      lines: [{ row: 1 }, { row: 2 }],
      kinds: ["amphora_create"],
      skus: { "101": "SKU-101" },
      says: /row 2: variant 102 resolves to no SKU/,
    },
    {
      name: "a customs parcel with more than 5 lines",
      lines: [1, 2, 3, 4, 5, 6].map((row) => ({ row })),
      kinds: ["correos_label"],
      zip: "35001",
      says: /customs: the parcel has 6 lines and Correos accepts at most 5 \(rows 1, 2, 3, 4, 5, 6\)/,
    },
  ])("$name", async (c: any) => {
    await seed({ lines: c.lines, kinds: c.kinds, zip: c.zip });
    if (c.refundable) refundableAll(c.refundable);
    if (c.skus) shopify.skus.mockResolvedValue(c.skus);
    expect(await refusal()).toMatch(c.says);
  });

  it("every problem is named in ONE refusal (the whole agreement, D-T9a)", async () => {
    await seed({ lines: [{ row: 1 }, { row: 2 }, { row: 3 }], kinds: ["amphora_create"] });
    refundableAll({ [fli(1)]: 0 });
    shopify.skus.mockResolvedValue({ "101": "SKU-101", "102": "SKU-102" });
    const said = await refusal();
    expect(said).toMatch(/row 1: Shopify will take back 0/);
    expect(said).toMatch(/row 3: variant 103 resolves to no SKU/);
  });

  it("passes and freezes: lines with their SKUs; the booking from the order read ONCE; 6 mainland lines need no customs", async () => {
    expect(MAX_CUSTOMS_LINES).toBe(5);
    await seed({ lines: [1, 2, 3, 4, 5, 6].map((row) => ({ row })), kinds: ["correos_label", "amphora_create"], zip: "28001" });
    const checked = await checkAgreement(scope, SHIP);
    expect(checked.lines.map((l) => [l.productsorderId, l.quantity, l.sku])).toEqual(
      [1, 2, 3, 4, 5, 6].map((r) => [r, 1, `SKU-${100 + r}`])
    );
    expect(checked.booking).toMatchObject({
      sender: { name: "Ana", firstSurname: "Ruiz", address1: "Calle Mayor 12", zip: "28001", email: "ana@example.com" },
      customsRequired: false,
    });
    expect(checked.booking!.parcel).toHaveLength(6);
    expect(checked.booking!.parcel[0]).toEqual({ productsorderId: 1, quantity: 1, title: "TEE 1", unitPrice: 30 });
  });

  // F4-4a [F5]: the SKU is the parcel's membership, so it is resolved and
  // frozen for EVERY lane — a CORREOS return without pre-registration included.
  it("no correos_label and no amphora_create planned: no booking, but the SKU is still resolved", async () => {
    await seed({ lines: [{ row: 1 }], kinds: [] });
    const checked = await checkAgreement(scope, SHIP);
    expect(checked.booking).toBeNull();
    expect(checked.lines[0].sku).toBe("SKU-101");
    expect(shopify.skus).toHaveBeenCalledTimes(1);
  });

  it("a lane with no Amphora create still refuses a line whose variant resolves to no SKU", async () => {
    await seed({ lines: [{ row: 1 }], kinds: ["correos_label"] });
    shopify.skus.mockResolvedValue({});
    expect(await refusal()).toMatch(/row 1: variant 101 resolves to no SKU/);
  });
});
