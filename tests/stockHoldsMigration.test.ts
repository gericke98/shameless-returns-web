import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, settlementDatabase } from "./support/settlementDb";
import { insertShipment } from "./support/parcelShipment";

// drizzle/0029 (exchange reservation plan R2-2, R3-3): one live Amphora stock
// hold per accepted exchange line, its name derived by the database from its
// own id, and the two effects that name it. Pinned like the other migration
// tests: every invariant a constraint, re-runnable, in the chain after 0028.

const MIGRATION = "drizzle/0029_amphora_stock_holds.sql";
const ORDER = "100";
const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const HOLD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HOLD2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

describe("drizzle/0029 — Amphora stock holds", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  async function seed() {
    await q(`INSERT INTO orders (id, order_number, email) VALUES ($1, '#9100', 'c@example.com')`, [ORDER]);
    await q(`INSERT INTO productsorder (id, order_id, quantity, action) VALUES (1, $1, 1, 'CAMBIO'), (2, $1, 1, 'CAMBIO')`, [ORDER]);
    await q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, processing_at, accepted_at, payment_provenance)
       VALUES ('es', 'request', $1, $2, 'accepted', 'agreed', 'refund', 'AMPHORA', 0,0,0,0,0,0,0,0,0,0, now(), now(), 'free')`,
      [SUB, ORDER]
    );
    await insertShipment(q, { id: SHIP, submissionId: SUB, orderId: ORDER, method: "AMPHORA" });
  }

  const hold = (id: string, extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      id, submission_id: SUB, order_id: ORDER, productsorder_id: 1, replacement_variant_id: "gid://shopify/ProductVariant/7",
      replacement_sku: "SKU-7", units: 1, unblock_at: "2027-03-01T00:00:00Z", ...extra,
    };
    const cols = Object.keys(row);
    return q(`INSERT INTO amphora_stock_holds (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  };

  it("derives the Amphora name from the row's own id, and refuses a writer that types one", async () => {
    await seed();
    await hold(HOLD);
    expect(await q(`SELECT amphora_name, state FROM amphora_stock_holds`)).toEqual([{ amphora_name: `#RSV-${HOLD}`, state: "requested" }]);
    expect(await violated(hold(HOLD2, { amphora_name: "#RSV-x" }))).toMatch(/amphora_name|generated/);
  });

  it("allows one LIVE hold per line, and a new one once the old is released", async () => {
    await seed();
    await hold(HOLD);
    expect(await violated(hold(HOLD2))).toBe("amphora_stock_holds_one_live_uq");
    await hold(HOLD2, { productsorder_id: 2 }); // another line of the same SKU: its own row
    await q(
      `UPDATE amphora_stock_holds SET state = 'released', release_reason = 'cancelled', release_requested_at = now(), released_at = now()
        WHERE id = $1`,
      [HOLD]
    );
    expect(await violated(hold("cccccccc-0000-4000-8000-000000000000"))).toBe("(no violation)");
  });

  it("states, reasons and timestamps agree", async () => {
    await seed();
    await hold(HOLD);
    expect(await violated(q(`UPDATE amphora_stock_holds SET state = 'gone' WHERE id = $1`, [HOLD]))).toBe("amphora_stock_holds_state_check");
    expect(await violated(q(`UPDATE amphora_stock_holds SET state = 'released', released_at = now() WHERE id = $1`, [HOLD]))).toBe(
      "amphora_stock_holds_released_check"
    );
    expect(await violated(q(`UPDATE amphora_stock_holds SET release_reason = 'cancelled' WHERE id = $1`, [HOLD]))).toBe(
      "amphora_stock_holds_release_check"
    );
    expect(await violated(q(`UPDATE amphora_stock_holds SET release_reason = 'because', release_requested_at = now() WHERE id = $1`, [HOLD]))).toBe(
      "amphora_stock_holds_release_reason_check"
    );
    expect(await violated(q(`UPDATE amphora_stock_holds SET state = 'reserved', reserved_at = now() WHERE id = $1`, [HOLD]))).toBe(
      "amphora_stock_holds_reserved_check"
    );
    expect(await violated(hold(HOLD2, { productsorder_id: 2, units: 0 }))).toBe("amphora_stock_holds_units_check");
    expect(await violated(hold(HOLD2, { productsorder_id: 999 }))).toBe("amphora_stock_holds_row_fk");
  });

  it("a hold's effects name it, live on a shipment, never planned, one of each kind", async () => {
    await seed();
    await hold(HOLD);
    const effect = (kind: string, key: string, holdId: string | null, seq: number | null = null) =>
      q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, stock_hold_id, seq) VALUES ($1, $2, $3, $4, $5)`, [SHIP, kind, key, holdId, seq]);
    expect(await violated(effect("amphora_reserve", `reserve:${HOLD}`, HOLD))).toBe("(no violation)");
    expect(await violated(effect("amphora_reserve_release", `release:${HOLD}`, HOLD))).toBe("(no violation)");
    expect(await violated(effect("amphora_reserve", "reserve:again", HOLD))).toBe("shipment_effects_stock_hold_uq");
    expect(await violated(effect("amphora_reserve", "reserve:none", null))).toBe("shipment_effects_stock_hold_check");
    expect(await violated(effect("notify", "label", HOLD))).toBe("shipment_effects_stock_hold_check");
    await hold(HOLD2, { productsorder_id: 2 });
    expect(await violated(effect("amphora_reserve", `reserve:${HOLD2}`, HOLD2, 9))).toBe("shipment_effects_stock_hold_check");
  });

  it("settlement holds take the refused-release cause", async () => {
    await seed();
    expect(
      await violated(q(`INSERT INTO settlement_holds (id, submission_id, cause, detail) VALUES (gen_random_uuid(), $1, 'stock-hold-release-refused', '{}')`, [SUB]))
    ).toBe("(no violation)");
  });

  it("is in the chain right after 0028, and applying it again changes nothing", async () => {
    const at = MIGRATIONS.indexOf(MIGRATION);
    expect(MIGRATIONS[at - 1]).toBe("drizzle/0028_gateway_key_fences.sql");
    await seed();
    await hold(HOLD);
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`SELECT id, state FROM amphora_stock_holds`)).toEqual([{ id: HOLD, state: "requested" }]);
  });
});
