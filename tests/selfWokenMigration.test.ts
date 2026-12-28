import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { settlementDatabase } from "./support/settlementDb";

// drizzle/0022 (F4 SELF wake diagnosis, W2): the wake a SELF lifecycle is owed
// is explicit data — `return_submissions.self_woken_attempt_id`, a reference
// to the verified attempt whose wake was delivered. Pinned like
// tests/track17Migration: additive, typed, and bound to a real attempt.

const MIGRATION = "drizzle/0022_self_woken_attempt.sql";
const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const REG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

describe("drizzle/0022 — W2: the SELF wake delivered, as data", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  const submission = () =>
    q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, processing_at, accepted_at, payment_provenance)
       VALUES ('es', 'request', $1, '100', 'accepted', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0, now(), now(), 'free')
       RETURNING self_woken_attempt_id`,
      [SUB]
    );

  it("additive: nullable, and an existing writer's insert leaves it NULL (no wake delivered yet)", async () => {
    expect(await submission()).toEqual([{ self_woken_attempt_id: null }]);
    const [column] = await q(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'return_submissions' AND column_name = 'self_woken_attempt_id'`
    );
    expect(column).toEqual({ data_type: "uuid", is_nullable: "YES", column_default: null });
  });

  it("references a real tracking attempt — never a made-up id", async () => {
    await submission();
    expect(await violated(q(`UPDATE return_submissions SET self_woken_attempt_id = gen_random_uuid() WHERE id = $1`, [SUB]))).toBe(
      "return_submissions_self_woken_attempt_fk"
    );
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin) VALUES ('es', 'order-record', $1, '100', 'lifecycle')`, [REG]);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, '100', 'lifecycle')`, [REG, SUB]);
    await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id) VALUES ($1, $2, '100', 'SELF', $3)`, [SHIP, SUB, REG]);
    const [{ id }] = await q(
      `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
       VALUES ($1, 'NX9', 'NACEX', 'u', 'verified', 'ops', now()) RETURNING id`,
      [SHIP]
    );
    await q(`UPDATE return_submissions SET self_woken_attempt_id = $2 WHERE id = $1`, [SUB, id]);
    expect((await q(`SELECT self_woken_attempt_id FROM return_submissions WHERE id = $1`, [SUB]))[0].self_woken_attempt_id).toBe(id);
  });

  it("is re-runnable (IF NOT EXISTS): a second application changes nothing", async () => {
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    const fks = await q(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'return_submissions'::regclass AND contype = 'f' AND conname LIKE '%self_woken%'`
    );
    expect(fks).toEqual([{ conname: "return_submissions_self_woken_attempt_fk" }]);
  });
});
