import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { HOLDS_LINES, SUBMISSION_STATES } from "@/lib/submissionStates";

// F4 migration (drizzle/0017): the lifecycle's invariants are the database's,
// not only the code's — ownership, the effect dispatch fence, one open tracking
// attempt, one productsorder row per Shopify line item.

// 0017 as it shipped: 0018 moves the physical columns (and their checks) to
// parcel_registrations, which tests/parcelRegistrationsMigration.test.ts covers.
const env = settlementDatabase({ through: "0017" });
const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";

async function submission(state: string, extra: Record<string, string> = {}, id = SUB, order = "100") {
  const cols: Record<string, string> = {
    id: `'${id}'`, order_id: `'${order}'`, state: `'${state}'`, tender: "'refund'", return_method: "'CORREOS'",
    return_leg_cents: "0", outbound_leg_cents: "0", charged_fee_cents: "0", returned_value_cents: "0",
    replacement_value_cents: "0", net_cents: "0", stripe_charge_cents: "0", waived_cents: "0", owed_cents: "0",
    residual_cents: "0", ...extra,
  };
  await q(`INSERT INTO return_submissions (${Object.keys(cols).join(", ")}) VALUES (${Object.values(cols).join(", ")})`);
}

const shipment = (order = "100", method = "CORREOS") =>
  q(`INSERT INTO return_shipments (id, submission_id, order_id, method) VALUES ('${SHIP}', '${SUB}', '${order}', '${method}')`);

const effect = (over: Record<string, string> = {}) => {
  const cols = { shipment_id: `'${SHIP}'`, kind: "'correos_label'", ...over };
  return q(`INSERT INTO shipment_effects (${Object.keys(cols).join(", ")}) VALUES (${Object.values(cols).join(", ")})`);
};

/** The constraint a statement violated, by name (PGlite's message omits it). */
async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

describe("drizzle/0017 return lifecycle", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("re-running the migration is harmless", async () => {
    await env.pg.exec(readFileSync("drizzle/0017_return_lifecycle.sql", "utf8"));
    await env.pg.exec(readFileSync("drizzle/0017_return_lifecycle.sql", "utf8"));
  });

  it("processing and failed are states, each with its own timestamp", async () => {
    expect(await violated(submission("processing"))).toMatch(/processing_at_check/);
    await submission("processing", { processing_at: "now()" });
    expect(await violated(q(`UPDATE return_submissions SET state = 'failed'`))).toMatch(/failed_check/);
    await q(`UPDATE return_submissions SET state = 'failed', failed_at = now(), failed_reason = 'shopify-request-open'`);
    expect(await violated(q(`UPDATE return_submissions SET state = 'booked'`))).toMatch(/state_check/);
  });

  it("a shipment belongs to its submission AND that submission's order", async () => {
    await submission("processing", { processing_at: "now()" });
    expect(await violated(shipment("999"))).toMatch(/submission_fk/);
    await shipment();
    expect(await violated(q(`INSERT INTO return_shipments (submission_id, order_id, method)
      VALUES ('${SUB}', '100', 'CORREOS')`))).toMatch(/submission_id|unique|duplicate/i);
  });

  it("a SELF shipment with a locator names its carrier", async () => {
    await submission("processing", { processing_at: "now()" });
    await shipment("100", "SELF");
    expect(await violated(q(`UPDATE return_shipments SET locator = 'X1'`))).toMatch(/self_needs_carrier/);
    await q(`UPDATE return_shipments SET locator = 'X1', carrier = 'NACEX'`);
  });

  it("an effect is dispatched only with its claim, frozen request and generation", async () => {
    await submission("processing", { processing_at: "now()" });
    await shipment();
    expect(await violated(effect({ state: "'dispatched'" }))).toMatch(/dispatch_check/);
    await effect({
      state: "'dispatched'", claim_token: "gen_random_uuid()", dispatched_at: "now()",
      request: `'{"a":1}'::jsonb`, generation: "1",
    });
    expect(await violated(q(`UPDATE shipment_effects SET state = 'confirmed'`))).toMatch(/outcome_check/);
    expect(await violated(q(`UPDATE shipment_effects SET state = 'resolved', outcome_at = now()`))).toMatch(
      /resolved_check/
    );
  });

  it("one effect per (shipment, kind, command key)", async () => {
    await submission("processing", { processing_at: "now()" });
    await shipment();
    await effect({ kind: "'notify'", command_key: "'label'" });
    await effect({ kind: "'notify'", command_key: "'reminder-1'" });
    expect(await violated(effect({ kind: "'notify'", command_key: "'label'" }))).toMatch(/command_uq/);
  });

  it("one tracking attempt under review or verified per shipment; rejected ones do not count", async () => {
    await submission("processing", { processing_at: "now()" });
    await shipment("100", "SELF");
    const attempt = (state = "submitted") =>
      q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
         VALUES ('${SHIP}', 'L', 'NACEX', 'u', '${state}', ${state === "submitted" ? "NULL" : "'ops'"},
                 ${state === "submitted" ? "NULL" : "now()"})`);
    await attempt();
    expect(await violated(attempt())).toMatch(/one_open/);
    await q(`UPDATE tracking_attempts SET state = 'rejected', decided_by = 'ops', decided_at = now()`);
    await attempt();
  });

  it("the command id is unique per order", async () => {
    const cmd = "44444444-4444-4444-8444-444444444444";
    await submission("awaiting_payment", { command_id: `'${cmd}'` });
    expect(
      await violated(submission("superseded", { command_id: `'${cmd}'` }, "55555555-5555-4555-8555-555555555555"))
    ).toMatch(/command_uq/);
    await submission("superseded", { command_id: `'${cmd}'` }, "55555555-5555-4555-8555-555555555555", "200");
  });

  it("one productsorder row per (order, Shopify line item)", async () => {
    const row = () =>
      q(`INSERT INTO productsorder (line_item, order_id, product_id, title, variant_title, variant_id, price, quantity, changed)
         VALUES ('L1', '100', 'P', 't', 'v', 'V', '10', 1, false)`);
    await row();
    expect(await violated(row())).toMatch(/order_line_uq/);
  });
  // ── T9.1: one holder per productsorder line ──────────────────────────────
  const line = (sub: string, po: number) =>
    q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity,
         action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
       VALUES ('${sub}', (SELECT state FROM return_submissions WHERE id = '${sub}'), ${po}, 'L', 1, 'DEVOLUCIÓN', 0, 0, 0, 0, 0)`);
  const OTHER = "66666666-6666-4666-8666-666666666666";

  it("the one-holder index's predicate is exactly HOLDS_LINES (lib/submissionStates.ts)", async () => {
    const [index] = await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'submission_lines_one_holder'`);
    expect(index.indexdef).toMatch(/UNIQUE INDEX submission_lines_one_holder ON public\.submission_lines USING btree \(productsorder_id\) WHERE/);
    const predicate = String(index.indexdef).slice(String(index.indexdef).indexOf(" WHERE "));
    const named = SUBMISSION_STATES.filter((state) => predicate.includes(`'${state}'`));
    expect(named).toEqual([...HOLDS_LINES]);
  });

  it("a line carries its submission's state: written with it, and every state change cascades to it", async () => {
    await submission("awaiting_payment");
    expect(await violated(q(`INSERT INTO submission_lines (submission_id, productsorder_id, shopify_line_item_id, quantity,
         action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents)
       VALUES ('${SUB}', 1, 'L', 1, 'DEVOLUCIÓN', 0, 0, 0, 0)`))).toMatch(/submission_state|not-null|null value/i);
    expect(await violated(q(`INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id,
         quantity, action, returned_cents, replacement_cents, pay_cents, stripe_funded_cents, carried_cents)
       VALUES ('${SUB}', 'accepted', 1, 'L', 1, 'DEVOLUCIÓN', 0, 0, 0, 0, 0)`))).toMatch(/state_fk/);
    await line(SUB, 1);
    await q(`UPDATE return_submissions SET state = 'processing', processing_at = now()`);
    expect(await q(`SELECT submission_state FROM submission_lines`)).toEqual([{ submission_state: "processing" }]);
    await q(`DELETE FROM return_submissions`);
    expect(await q(`SELECT 1 FROM submission_lines`)).toEqual([]);
  });

  it("a line held by one submission cannot be taken by another; released lines can", async () => {
    await submission("processing", { processing_at: "now()" });
    await line(SUB, 1);
    await submission("awaiting_payment", {}, OTHER);
    expect(await violated(line(OTHER, 1))).toMatch(/one_holder/);
    await q(`UPDATE return_submissions SET state = 'failed', failed_at = now(), failed_reason = 'x' WHERE id = '${SUB}'`);
    expect(await violated(line(OTHER, 1))).toMatch(/one_holder/);
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = '${SUB}'`);
    await line(OTHER, 1);
    // A state change that would make two holders is refused at the parent.
    await q(`UPDATE return_submissions SET state = 'superseded' WHERE id = '${OTHER}'`);
    await submission("awaiting_payment", {}, "77777777-7777-4777-8777-777777777777", "300");
    await line("77777777-7777-4777-8777-777777777777", 1);
    expect(await violated(q(`UPDATE return_submissions SET state = 'awaiting_payment' WHERE id = '${OTHER}'`))).toMatch(
      /one_holder|one_awaiting/
    );
  });
});
