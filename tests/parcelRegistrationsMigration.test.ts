import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as schema from "@/db/schema";
import { FROZEN_ORDER_COLUMNS_DDL, MIGRATIONS } from "./support/settlementDb";
import { censusRun } from "./support/decisions";
import { pg16Available, startPg16 } from "./support/pg16";

// F4-4a migration (drizzle/0018): the parcel is its own entity, and its
// invariants are the database's — cross-order and wrong-parcel ownership,
// one live parcel per row, write-once receipt reservations under a capacity
// check, immutable snapshots and investigation clocks, bound open shortfalls.

const F44 = "drizzle/0018_parcel_registrations.sql";
const PRE = MIGRATIONS.slice(0, MIGRATIONS.indexOf(F44));

function createTableFromSchema(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((c) => `"${c.name}" ${c.getSQLType()}${c.primary ? " PRIMARY KEY" : ""}`);
  return `CREATE TABLE IF NOT EXISTS "${config.name}" (${columns.join(", ")})`;
}

/** A fresh database with every migration up to 0017 (plus 0005), and 0018 when asked. */
async function database(with0018: boolean) {
  const pg = new PGlite();
  await pg.exec(createTableFromSchema(schema.orders));
  await pg.exec(FROZEN_ORDER_COLUMNS_DDL);
  await pg.exec(createTableFromSchema(schema.productsOrder));
  await pg.exec(`CREATE TABLE IF NOT EXISTS "return_labels" (id serial PRIMARY KEY, order_id text NOT NULL,
    tracking_number text NOT NULL, pdf_base64 text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  await pg.exec(readFileSync("drizzle/0005_receipt_shortfalls.sql", "utf8"));
  for (const file of PRE) await pg.exec(readFileSync(file, "utf8"));
  if (with0018) await pg.exec(readFileSync(F44, "utf8"));
  return pg;
}

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

const SUB_A = "11111111-1111-4111-8111-111111111111";
const SUB_B = "22222222-2222-4222-8222-222222222222";
const REG_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REG_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REG_X = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** `language`: the chain includes drizzle/0030 (its NOT NULL email language columns). */
function seed(q: (s: string, p?: any[]) => Promise<any[]>, language = false) {
  const [cols, vals] = language ? ["email_locale, email_locale_basis, ", "'es', 'request', "] : ["", ""];
  const submission = (id: string, order: string, state = "accepted") =>
    q(`INSERT INTO return_submissions (${cols}id, order_id, state, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, accepted_at)
       VALUES (${vals}$1, $2, $3, 'refund', 'AMPHORA', 0,0,0,0,0,0,0,0,0,0, now())`, [id, order, state]);
  const row = (id: number, order: string) =>
    q(`INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id, price, quantity, changed)
       VALUES ($1::int, $2, 'li' || $1::int::text, 'p', 't', 'M', 'v', '50', 1, false)`, [id, order]);
  const line = (sub: string, po: number) =>
    q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity,
         action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, sku, return_line_item_id, carried_cents)
       VALUES ($1::uuid, (SELECT state FROM return_submissions WHERE id = $1::uuid), $2::int, 'li', 1, 'DEVOLUCIÓN', 0, 0, 0, 0, 'SKU-X', 'rli' || $2::int::text, 0)`,
      [sub, po]);
  // R1-A1 (drizzle/0034, in the full chain): a stored count is a current one.
  const counted = language && MIGRATIONS.includes("drizzle/0034_receipt_count_authority.sql");
  const registration = (id: string, order: string, received: Record<string, number> | null = null) =>
    q(`INSERT INTO parcel_registrations (${cols}id, order_id, origin, received_items, received_observed_at${counted ? ", count_state" : ""})
       VALUES (${language ? "'es', 'order-record', " : ""}$1::uuid, $2, 'lifecycle', $3::jsonb, CASE WHEN $3::jsonb IS NULL THEN NULL ELSE now() END${
         counted ? ", CASE WHEN $3::jsonb IS NULL THEN NULL ELSE 'counted' END" : ""
       })`,
      [id, order, received === null ? null : JSON.stringify(received)]);
  const link = (reg: string, sub: string, order: string) =>
    q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, $3, 'lifecycle')`,
      [reg, sub, order]);
  const parcelLine = (reg: string, po: number, sub: string | null, order = "100", qty = 1, sku = "SKU-X") =>
    q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
         shopify_return_line_item_id, sku, quantity, source)
       VALUES ($1::uuid, (SELECT state FROM parcel_registrations WHERE id = $1::uuid), $3, $2::int, $4::uuid, 'rli' || $2::int::text, $6, $5, 'checked_request')`,
      [reg, po, order, sub, qty, sku]);
  const reserve = (reg: string, po: number, units = 1, source = "admission", order = "100", sku = "SKU-X") =>
    q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
       VALUES ($1, $2, $5, $6, $3, $4::text, CASE WHEN $4::text = 'allocation' THEN 'ops' END)`, [po, reg, units, source, order, sku]);
  return { submission, row, line, registration, link, parcelLine, reserve };
}

describe("drizzle/0018 parcel registrations", () => {
  let pg: PGlite;
  const q = async (s: string, p: any[] = []) => (await pg.query<any>(s, p)).rows;
  const s = seed(q);

  beforeAll(async () => {
    pg = await database(true);
  });
  beforeEach(async () => {
    // write-once tables are emptied around their triggers
    await pg.exec(`ALTER TABLE parcel_investigations DISABLE TRIGGER parcel_investigations_no_delete;
      DELETE FROM parcel_investigations; ALTER TABLE parcel_investigations ENABLE TRIGGER parcel_investigations_no_delete;
      ALTER TABLE receipt_reservations DISABLE TRIGGER receipt_reservations_write_once;
      DELETE FROM receipt_reservations; ALTER TABLE receipt_reservations ENABLE TRIGGER receipt_reservations_write_once;
      ALTER TABLE line_dispositions DISABLE TRIGGER line_dispositions_write_once;
      DELETE FROM line_dispositions; ALTER TABLE line_dispositions ENABLE TRIGGER line_dispositions_write_once;
      ALTER TABLE parcel_dispositions DISABLE TRIGGER parcel_dispositions_write_once;
      DELETE FROM parcel_dispositions; ALTER TABLE parcel_dispositions ENABLE TRIGGER parcel_dispositions_write_once;
      ALTER TABLE order_return_snapshots DISABLE TRIGGER order_return_snapshots_immutable;
      DELETE FROM order_return_snapshots; ALTER TABLE order_return_snapshots ENABLE TRIGGER order_return_snapshots_immutable;`);
    await pg.exec(`
      UPDATE return_submissions SET holder_command = NULL; DELETE FROM registration_commands;
      DELETE FROM cutover_evidence;
      DELETE FROM notification_history; DELETE FROM receipt_shortfalls; DELETE FROM parcel_lines;
      DELETE FROM return_shipments; DELETE FROM registration_links; DELETE FROM parcel_registrations;
      DELETE FROM parcel_decisions; DELETE FROM submission_lines; DELETE FROM return_submissions;
      DELETE FROM productsorder; DELETE FROM orders;`);
    await s.submission(SUB_A, "100");
    await s.submission(SUB_B, "100");
    await s.row(1, "100");
    await s.row(2, "100");
    await s.line(SUB_A, 1);
    await s.line(SUB_B, 2);
  });

  it("re-running the migration is harmless", async () => {
    await pg.exec(readFileSync(F44, "utf8"));
  });

  it("verify 2 #2: a cancellation hold names a command of the submission's OWN order, and only with the holder word", async () => {
    const CMD = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const SUB_C = "33333333-3333-4333-8333-333333333333";
    await s.registration(REG_1, "100");
    await q(`INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, decided_by)
             VALUES ($1, $2, '100', 'amphora_cancel', ARRAY[$3::uuid], 'undispatched', 'santi')`, [CMD, REG_1, SUB_A]);
    // Codex probe 1: an order-200 submission referencing an order-100 command.
    await s.submission(SUB_C, "200");
    expect(await violated(q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now(), holder_command = $1 WHERE id = $2`, [CMD, SUB_C])))
      .toMatch(/holder_command_fk/);
    // Codex probe 2: a command with a NULL holder.
    expect(await violated(q(`UPDATE return_submissions SET holder = NULL, holder_command = $1 WHERE id = $2`, [CMD, SUB_A])))
      .toMatch(/holder_command_check/);
    // The valid shape: same order, holder 'cancellation'.
    await q(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now(), holder_command = $1 WHERE id = $2`, [CMD, SUB_A]);
  });

  it("refuses a link or a parcel line across orders", async () => {
    await s.registration(REG_X, "999");
    expect(await violated(s.link(REG_X, SUB_A, "100"))).toMatch(/registration_fk/);
    expect(await violated(s.link(REG_X, SUB_A, "999"))).toMatch(/submission_fk/);
    await s.registration(REG_1, "100");
    await s.link(REG_1, SUB_A, "100");
    await s.row(3, "999");
    expect(await violated(s.parcelLine(REG_1, 3, null, "100"))).toMatch(/row_fk/);
  });

  it("refuses a same-order line owned by a submission linked to ANOTHER parcel (R3-7)", async () => {
    await s.registration(REG_1, "100");
    await s.registration(REG_2, "100");
    await s.link(REG_1, SUB_A, "100");
    await s.link(REG_2, SUB_B, "100");
    expect(await violated(s.parcelLine(REG_2, 1, SUB_A))).toMatch(/link_fk/);
    await s.parcelLine(REG_1, 1, SUB_A);
  });

  it("a row travels in one LIVE parcel; cancelling the parcel frees it (cascade)", async () => {
    await s.registration(REG_1, "100");
    await s.registration(REG_2, "100");
    await s.link(REG_1, SUB_A, "100");
    await s.link(REG_2, SUB_A, "100");
    await s.parcelLine(REG_1, 1, SUB_A);
    expect(await violated(s.parcelLine(REG_2, 1, SUB_A))).toMatch(/one_live_parcel|duplicate/);
    await q(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [REG_1]);
    expect((await q(`SELECT registration_state FROM parcel_lines WHERE registration_id = $1`, [REG_1]))[0].registration_state).toBe("cancelled");
    await s.parcelLine(REG_2, 1, SUB_A);
  });

  it("a legacy link needs a decision and its Shopify return; a lifecycle link may wait for it", async () => {
    await s.registration(REG_1, "100");
    expect(
      await violated(q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by, shopify_return_id)
                        VALUES ($1, $2, '100', 'santi', 'gid://shopify/Return/1')`, [REG_1, SUB_A]))
    ).toMatch(/decided_check/);
    const [d] = await q(`INSERT INTO parcel_decisions (order_id, payload, decided_by, evidence) VALUES ('100', '{}', 'santi', '[]') RETURNING id`);
    expect(
      await violated(q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by, decision_id)
                        VALUES ($1, $2, '100', 'santi', $3)`, [REG_1, SUB_A, d.id]))
    ).toMatch(/return_check/);
    expect(await violated(q(`INSERT INTO parcel_registrations (order_id, origin) VALUES ('100', 'legacy')`))).toMatch(/legacy_decided/);
  });

  it("the snapshot is immutable", async () => {
    await q(`INSERT INTO order_return_snapshots (order_id, order_columns, labels) VALUES ('100', '{}', '[]')`);
    expect(await violated(q(`UPDATE order_return_snapshots SET labels = '[1]'`))).toMatch(/write-once/);
    expect(await violated(q(`DELETE FROM order_return_snapshots`))).toMatch(/write-once/);
  });

  it("an OPEN shortfall must name its parcel; a resolved historical one need not", async () => {
    expect(
      await violated(q(`INSERT INTO receipt_shortfalls (amphora_return_id, order_id, sku, declared_qty, received_qty)
                        VALUES ('RET 1', '100', 'SKU-X', 1, 0)`))
    ).toMatch(/open_bound/);
    await q(`INSERT INTO receipt_shortfalls (amphora_return_id, order_id, sku, declared_qty, received_qty, resolved_at)
             VALUES ('RET 1', '100', 'SKU-X', 1, 0, now())`);
    await s.registration(REG_1, "100");
    await q(`INSERT INTO receipt_shortfalls (amphora_return_id, order_id, sku, declared_qty, received_qty, registration_id)
             VALUES ('RET 2', '100', 'SKU-X', 1, 0, $1)`, [REG_1]);
  });

  describe("receipt reservations (R3-1)", () => {
    beforeEach(async () => {
      await s.registration(REG_1, "100", { "SKU-X": 1 });
      await s.link(REG_1, SUB_A, "100");
      await s.link(REG_1, SUB_B, "100");
      await s.parcelLine(REG_1, 1, SUB_A);
      await s.parcelLine(REG_1, 2, SUB_B);
    });

    it("one received unit can be reserved once", async () => {
      await s.reserve(REG_1, 1);
      expect(await violated(s.reserve(REG_1, 2))).toMatch(/1 reserved; 1 more refused/);
      expect(await violated(s.reserve(REG_1, 2, 1, "allocation"))).toMatch(/more refused/);
    });

    it("a historical reservation is the past: it may exceed capacity and then holds everyone else", async () => {
      await q(`UPDATE parcel_registrations SET received_items = '{"SKU-X": 0}' WHERE id = $1`, [REG_1]);
      await s.reserve(REG_1, 1, 1, "historical");
      await q(`UPDATE parcel_registrations SET received_items = '{"SKU-X": 1}' WHERE id = $1`, [REG_1]);
      expect(await violated(s.reserve(REG_1, 2))).toMatch(/more refused/);
    });

    it("is write-once, per line, for no more than the line and its own SKU", async () => {
      await s.reserve(REG_1, 1);
      expect(await violated(q(`UPDATE receipt_reservations SET units = 1`))).toMatch(/write-once/);
      expect(await violated(q(`DELETE FROM receipt_reservations`))).toMatch(/write-once/);
      expect(await violated(s.reserve(REG_1, 2, 2))).toMatch(/must be its whole 1/);
      expect(await violated(s.reserve(REG_1, 2, 1, "admission", "100", "SKU-Y"))).toMatch(/no SKU SKU-Y/);
    });

    it("an unread parcel has no capacity", async () => {
      await q(`UPDATE parcel_registrations SET received_items = NULL, received_observed_at = NULL WHERE id = $1`, [REG_1]);
      expect(await violated(s.reserve(REG_1, 1))).toMatch(/0 received/);
    });
  });

  it("investigations: one open case per subject and cause, an immutable clock, a terminal resolution", async () => {
    await s.registration(REG_1, "100");
    const open = (cause = "not_counted") =>
      q(`INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, blocked_since)
         VALUES ('reg:' || $1::uuid::text, $1::uuid, '100', $2, now()) RETURNING id`, [REG_1, cause]);
    const [inv] = await open();
    expect(await violated(open())).toMatch(/open_uq|duplicate/);
    await open("not_in_warehouse");
    expect(await violated(q(`UPDATE parcel_investigations SET blocked_since = now() + interval '1 day' WHERE id = $1`, [inv.id]))).toMatch(/set once/);
    expect(
      await violated(q(`INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, blocked_since)
                        VALUES ('reg:other', $1, '100', 'unreadable_count', now())`, [REG_1]))
    ).toMatch(/subject_check/);
    expect(
      await violated(q(`UPDATE parcel_investigations SET resolved_at = now(), resolution = 'disposition', resolved_by = 'ops' WHERE id = $1`, [inv.id]))
    ).toMatch(/resolved_check/);
    await q(`UPDATE parcel_investigations SET resolved_at = now(), resolution = 'settled', resolved_by = 'ops' WHERE id = $1`, [inv.id]);
    await open(); // a new case after the old one closed
    expect(await violated(q(`DELETE FROM parcel_investigations`))).toMatch(/write-once/);
  });

  it("a line disposition is write-once", async () => {
    const run = await censusRun(q, { only: [1, 2] });
    await q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
             VALUES (1, '100', 'paid-outside', '{}', 'santi', gen_random_uuid(), '{}'::jsonb, $1)`, [run]);
    expect(await violated(q(`UPDATE line_dispositions SET disposition = 'not-a-return'`))).toMatch(/write-once/);
    expect(
      await violated(q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by, decision_id, decision, census_run_id)
                        VALUES (2, '100', 'return-recreated', '{}', 'santi', gen_random_uuid(), '{}'::jsonb, $1)`, [run]))
    ).toMatch(/disposition_check/);
  });
});

describe("drizzle/0018 backfill from existing lifecycle shipments", () => {
  it("moves each shipment's physical facts onto its own registration and links it", async () => {
    const pg = await database(false);
    const q = async (s: string, p: any[] = []) => (await pg.query<any>(s, p)).rows;
    const s = seed(q);
    await s.submission(SUB_A, "100");
    await q(`UPDATE return_submissions SET shopify_return_id = 'gid://shopify/Return/9' WHERE id = $1`, [SUB_A]);
    await s.row(1, "100");
    await s.line(SUB_A, 1);
    await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, amphora_return_id, amphora_external_id,
               locator, carrier, carrier_url, status)
             VALUES ('33333333-3333-4333-8333-333333333333', $1::uuid, '100', 'AMPHORA', 'RET 7', $1::text, 'UPS1', 'UPS', 'u', 'APROVED')`,
      [SUB_A]);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, seq) VALUES ('33333333-3333-4333-8333-333333333333', 'shopify_return', 1)`);
    await pg.exec(readFileSync(F44, "utf8"));
    const [reg] = await q(`SELECT r.* FROM parcel_registrations r JOIN return_shipments sh ON sh.registration_id = r.id`);
    expect(reg).toMatchObject({ order_id: "100", origin: "lifecycle", state: "live", amphora_return_id: "RET 7", locator: "UPS1", carrier: "UPS", status: "APROVED" });
    expect(await q(`SELECT shopify_return_id, decided_by FROM registration_links`)).toEqual([
      { shopify_return_id: "gid://shopify/Return/9", decided_by: "lifecycle" },
    ]);
    expect(await q(`SELECT productsorder_id, sku, submission_id FROM parcel_lines`)).toEqual([
      { productsorder_id: 1, sku: "SKU-X", submission_id: SUB_A },
    ]);
    const cols = await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'return_shipments'`);
    expect(cols.map((c) => c.column_name)).not.toContain("locator");
  });

  it("Codex F15: a migrated line whose units were already spent (admitted or settled) gets its historical reservation", async () => {
    const pg = await database(false);
    const q = async (s: string, p: any[] = []) => (await pg.query<any>(s, p)).rows;
    const s = seed(q);
    await s.submission(SUB_A, "100");
    await q(`UPDATE return_submissions SET shopify_return_id = 'gid://shopify/Return/9' WHERE id = $1`, [SUB_A]);
    for (const po of [1, 2, 3]) {
      await s.row(po, "100");
      await s.line(SUB_A, po);
    }
    // Row 1 settled, row 2 admitted (operation in flight), row 3 never admitted.
    await q(`UPDATE submission_lines SET settled_at = now() WHERE productsorder_id = 1`);
    await q(`INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, request)
             VALUES (gen_random_uuid(), $1, 'process_refund', 'money:a:2', '{2}', '{}')`, [SUB_A]);
    await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, amphora_return_id, amphora_external_id, status)
             VALUES ('44444444-4444-4444-8444-444444444444', $1::uuid, '100', 'AMPHORA', 'RET 7', $1::text, 'RECEIVED')`, [SUB_A]);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, seq) VALUES ('44444444-4444-4444-8444-444444444444', 'shopify_return', 1)`);
    await pg.exec(readFileSync(F44, "utf8"));
    expect(await q(`SELECT productsorder_id, units, source FROM receipt_reservations ORDER BY productsorder_id`)).toEqual([
      { productsorder_id: 1, units: 1, source: "historical" },
      { productsorder_id: 2, units: 1, source: "historical" },
    ]);
  });

  it("refuses a database holding pre-lifecycle shipments (G1 runs after 0018)", async () => {
    const pg = await database(false);
    const q = async (s: string, p: any[] = []) => (await pg.query<any>(s, p)).rows;
    await seed(q).submission(SUB_A, "100");
    await q(`INSERT INTO return_shipments (submission_id, order_id, method, amphora_return_id) VALUES ($1, '100', 'SELF', 'RET 1')`, [SUB_A]);
    expect(await violated(pg.exec(readFileSync(F44, "utf8")))).toMatch(/run 0018 before G1/);
  });
});

describe.skipIf(!pg16Available)("receipt reservations under two connections (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    env = await startPg16();
    await env.pool.query(readFileSync("drizzle/0005_receipt_shortfalls.sql", "utf8"));
    if (!MIGRATIONS.includes(F44)) await env.pool.query(readFileSync(F44, "utf8"));
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });

  it("two admissions racing for one received unit: exactly one wins, whichever commits first", async () => {
    const q = async (s: string, p: any[] = []) => (await env.pool.query(s, p)).rows;
    const s = seed(q, MIGRATIONS.includes("drizzle/0030_email_language_and_command_payload.sql"));
    await q(`INSERT INTO orders (id) VALUES ('100')`);
    await s.submission(SUB_A, "100");
    await s.submission(SUB_B, "100");
    await s.row(1, "100");
    await s.row(2, "100");
    await s.line(SUB_A, 1);
    await s.line(SUB_B, 2);
    await s.registration(REG_1, "100", { "SKU-X": 1 });
    await s.link(REG_1, SUB_A, "100");
    await s.link(REG_1, SUB_B, "100");
    await s.parcelLine(REG_1, 1, SUB_A);
    await s.parcelLine(REG_1, 2, SUB_B);

    const a = await env.pool.connect();
    const b = await env.pool.connect();
    try {
      await a.query("BEGIN");
      await b.query("BEGIN");
      await a.query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source)
                     VALUES (1, $1, '100', 'SKU-X', 1, 'admission')`, [REG_1]);
      // b blocks on the registration lock a holds, then sees a's reservation
      const bInsert = b
        .query(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source)
                VALUES (2, $1, '100', 'SKU-X', 1, 'admission')`, [REG_1])
        .then(() => "inserted", (e) => String(e.message));
      await new Promise((r) => setTimeout(r, 200));
      await a.query("COMMIT");
      expect(await bInsert).toMatch(/more refused/);
      await b.query("ROLLBACK");
    } finally {
      a.release();
      b.release();
    }
    expect((await q(`SELECT productsorder_id FROM receipt_reservations`)).map((r) => r.productsorder_id)).toEqual([1]);
  });
});
