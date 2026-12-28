import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, settlementDatabase } from "./support/settlementDb";

// drizzle/0025 (change-method B2): the command's own tables and the columns
// it adds. Pinned like tests/selfWokenMigration: additive, every invariant a
// constraint, re-runnable, in the chain right after 0024.

const MIGRATION = "drizzle/0025_method_changes.sql";
const ORDER = "100";
const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const REG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANGE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OTHER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

describe("drizzle/0025 — the method-change command", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  async function seed() {
    await q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, processing_at, accepted_at, payment_provenance)
       VALUES ('es', 'request', $1, $2, 'accepted', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0, now(), now(), 'free')`,
      [SUB, ORDER]
    );
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin) VALUES ('es', 'order-record', $1, $2, 'lifecycle')`, [REG, ORDER]);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, $3, 'lifecycle')`, [REG, SUB, ORDER]);
    await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id) VALUES ($1, $2, $3, 'SELF', $4)`, [SHIP, SUB, ORDER, REG]);
  }

  /** An accepted (deduct) change with its frozen target and money. */
  const change = (id: string, state = "committed", extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      id, submission_id: SUB, order_id: ORDER, from_method: "SELF", to_method: "AMPHORA", request: "{}", requested_by: "test",
      requested_date: "2026-12-20", state, shipment_id: SHIP, registration_id: REG, amphora_return_id: "RET 5",
      amphora_order_id: "SHP 100", agreement_version: 1, old_charged_fee_cents: 0, new_charged_fee_cents: 500,
      settlement: "deduct", amount_cents: 0, new_agreement: "{}", committed_at: state === "committed" ? new Date().toISOString() : null,
      ...extra,
    };
    const cols = Object.keys(row);
    return q(`INSERT INTO method_changes (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  };

  it("additive: an existing writer's submission insert leaves holder_method_change NULL", async () => {
    await seed();
    expect(await q(`SELECT holder, holder_method_change FROM return_submissions WHERE id = $1`, [SUB])).toEqual([
      { holder: null, holder_method_change: null },
    ]);
  });

  it("a refusal carries its code and nothing else; an accepted change froze its target and money", async () => {
    await seed();
    expect(await violated(change(CHANGE, "refused"))).toBe("method_changes_refusal_check");
    expect(
      await violated(
        q(`INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, committed_at)
           VALUES ($1, $2, $3, 'SELF', 'AMPHORA', '{}', 't', '2026-12-20', 'committed', now())`, [CHANGE, SUB, ORDER])
      )
    ).toBe("method_changes_target_check");
    await q(`INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, refusal)
             VALUES ($1, $2, $3, 'SELF', 'AMPHORA', '{}', 't', '2026-12-20', 'refused', 'not-self')`, [CHANGE, SUB, ORDER]);
  });

  it("one live change per return; a terminal one does not count", async () => {
    await seed();
    await change(CHANGE);
    expect(await violated(change(OTHER))).toBe("method_changes_one_live");
    await q(`UPDATE method_changes SET state = 'done', completion = 'notice-sent', committed_at = now() WHERE id = $1`, [CHANGE]);
    await change(OTHER);
  });

  it("money: a pay link is owed money, waits without a payment, and is paid before it commits", async () => {
    await seed();
    expect(await violated(change(CHANGE, "awaiting_payment", { settlement: "pay-link", amount_cents: 0 }))).toBe("method_changes_money_check");
    expect(await violated(change(CHANGE, "committed", { settlement: "pay-link", amount_cents: 300 }))).toBe(
      "method_changes_committed_paid_check"
    );
    await change(CHANGE, "awaiting_payment", { settlement: "pay-link", amount_cents: 300 });
  });

  it("cm-plan N1: the change carries no booking of its own (its collection request does); a done change says how it completed, nothing else does", async () => {
    await seed();
    await change(CHANGE);
    const columns = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'method_changes'`)).map((r) => r.column_name);
    for (const gone of ["confirmed_date", "confirmed_by", "confirmation_evidence", "ticket_message_id", "confirmed_at"]) expect(columns).not.toContain(gone);
    expect(await q(`SELECT to_regclass('method_change_confirmations') AS a, to_regclass('method_change_observations') AS b`)).toEqual([{ a: null, b: null }]);
    expect(await violated(q(`UPDATE method_changes SET state = 'done', committed_at = now() WHERE id = $1`, [CHANGE]))).toBe("method_changes_completion_check");
    expect(await violated(q(`UPDATE method_changes SET completion = 'notice-sent' WHERE id = $1`, [CHANGE]))).toBe("method_changes_completion_check");
    expect(await violated(q(`UPDATE method_changes SET state = 'done', completion = 'emailed', committed_at = now() WHERE id = $1`, [CHANGE]))).toBe(
      "method_changes_completion_check"
    );
    for (const completion of ["notice-sent", "superseded-by-journey", "already-notified"]) {
      await q(`UPDATE method_changes SET state = 'done', completion = $2, committed_at = now() WHERE id = $1`, [CHANGE, completion]);
    }
  });

  it("K4: a lost target fails a change with a closed failure", async () => {
    await seed();
    await change(CHANGE);
    expect(await violated(q(`UPDATE method_changes SET state = 'failed', failure = 'target-lost' WHERE id = $1`, [CHANGE]))).toBe(
      "method_changes_failure_check"
    );
    await q(`UPDATE method_changes SET state = 'confirmed' WHERE id = $1`, [CHANGE]);
    await q(`UPDATE method_changes SET state = 'failed', failure = 'target-replaced' WHERE id = $1`, [CHANGE]);
    await q(`UPDATE method_changes SET failure = 'cancelled' WHERE id = $1`, [CHANGE]);
  });

  it("holder 'method_change' names its change, and only it does", async () => {
    await seed();
    await change(CHANGE);
    expect(await violated(q(`UPDATE return_submissions SET holder = 'method_change' WHERE id = $1`, [SUB]))).toBe(
      "return_submissions_holder_method_change_check"
    );
    expect(await violated(q(`UPDATE return_submissions SET holder = 'settlement', holder_method_change = $2 WHERE id = $1`, [SUB, CHANGE]))).toBe(
      "return_submissions_holder_method_change_check"
    );
    expect(await violated(q(`UPDATE return_submissions SET holder = 'method_change', holder_method_change = $2 WHERE id = $1`, [SUB, OTHER]))).toBe(
      "return_submissions_holder_method_change_fk"
    );
    await q(`UPDATE return_submissions SET holder = 'method_change', holder_method_change = $2 WHERE id = $1`, [SUB, CHANGE]);
  });

  it("the pickup effect kind exists, and never as a shipment's or a change's own effect (0027 makes it a collection request's)", async () => {
    await seed();
    await change(CHANGE);
    expect(await violated(q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'amphora_pickup', 'x')`, [SHIP]))).toBe(
      "shipment_effects_pickup_owner_check"
    );
    expect(await violated(q(`INSERT INTO shipment_effects (shipment_id, kind, command_key) VALUES ($1, 'amphora_teleport', 'x')`, [SHIP]))).toBe(
      "shipment_effects_kind_check"
    );
    expect(
      await violated(q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, method_change_id) VALUES ($1, 'amphora_pickup', $2, $3)`, [SHIP, CHANGE, CHANGE]))
    ).toBe("shipment_effects_pickup_owner_check");
  });

  it("a wake is owed once per change; a method-change payment names a real change", async () => {
    await seed();
    await change(CHANGE);
    await q(`INSERT INTO lifecycle_wakes (submission_id, method_change_id) VALUES ($1, $2)`, [SUB, CHANGE]);
    expect(await violated(q(`INSERT INTO lifecycle_wakes (submission_id, method_change_id) VALUES ($1, $2)`, [SUB, CHANGE]))).toBe(
      "lifecycle_wakes_change_uq"
    );
    const [{ id: pay }] = await q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ($1, 'pi_1', 'portal_checkout') RETURNING id`, [ORDER]);
    expect(
      await violated(q(`INSERT INTO submission_payments (submission_id, payment_id, order_id, role, method_change_id) VALUES ($1, $2, $3, 'method_change', $4)`, [SUB, pay, ORDER, OTHER]))
    ).toBe("submission_payments_method_change_fk");
  });

  it("is in the chain right after 0024, and applying it again changes nothing", async () => {
    const at = MIGRATIONS.indexOf(MIGRATION);
    expect(MIGRATIONS[at - 1]).toBe("drizzle/0024_payment_refunds.sql");
    await seed();
    await change(CHANGE);
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`SELECT id, state FROM method_changes`)).toEqual([{ id: CHANGE, state: "committed" }]);
  });
});
