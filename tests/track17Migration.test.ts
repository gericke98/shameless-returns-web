import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { canonicalTrackingNumber } from "@/lib/trackingNumber";

// drizzle/0021 (17track plan R4-7, R4-2): the carrier number's identity is its
// canonical form in the database too, and the columns the automatic re-check
// needs exist with their invariants. Pinned like tests/customerPathsMigration.

const MIGRATION = "drizzle/0021_track17_auto_check.sql";
const SUB = "11111111-1111-4111-8111-111111111111";
const SUB2 = "22222222-2222-4222-8222-222222222222";
const REG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SHIP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SHIP2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

/** `language`: the chain includes drizzle/0030 (its NOT NULL email language columns). */
function seeder(q: (s: string, p?: any[]) => Promise<any>, language = true) {
  const [cols, vals] = language ? ["email_locale, email_locale_basis, ", "'es', 'request', "] : ["", ""];
  const submission = (id: string) =>
    q(
      `INSERT INTO return_submissions (${cols}id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, processing_at, accepted_at, payment_provenance)
       VALUES (${vals}$1, '100', 'accepted', 'agreed', 'refund', 'SELF', 0,0,0,0,0,0,0,0,0,0, now(), now(), 'free')`,
      [id]
    );
  return {
    async twoShipments() {
      await submission(SUB);
      await submission(SUB2);
      await q(language
        ? `INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin) VALUES ('es', 'order-record', $1, '100', 'lifecycle')`
        : `INSERT INTO parcel_registrations (id, order_id, origin) VALUES ($1, '100', 'lifecycle')`, [REG]);
      for (const [ship, sub] of [[SHIP, SUB], [SHIP2, SUB2]]) {
        await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, '100', 'lifecycle')`, [REG, sub]);
        await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id) VALUES ($1, $2, '100', 'SELF', $3)`, [ship, sub, REG]);
      }
    },
    attempt: (shipment: string, locator: string, state = "verified") =>
      q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
         VALUES ($1, $2, 'UPS', 'https://u', $3, ${state === "submitted" ? "NULL, NULL" : "'ops', now()"})
         RETURNING id, number_key`, [shipment, locator, state]),
  };
}

describe("drizzle/0021 — R4-7: one number identity", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  const seed = seeder(q);
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  it("number_key is lib/trackingNumber's canonical form, for every spelling", async () => {
    await seed.twoShipments();
    for (const raw of ["1z abc", "1Z﻿ABC", "1Z​ABC", " 1z-a.b/c ", "1Zé ABC"]) {
      const [row] = await seed.attempt(SHIP, raw, "submitted");
      expect(row.number_key).toBe(canonicalTrackingNumber(raw));
      await q(`DELETE FROM tracking_attempts`);
    }
  });

  it("two spellings of one number cannot both claim it; a key with no letter or digit is refused", async () => {
    await seed.twoShipments();
    await seed.attempt(SHIP, "1Z ABC");
    expect(await violated(seed.attempt(SHIP2, "1Z​ABC"))).toBe("tracking_attempts_number_claim_uq");
    expect(await violated(seed.attempt(SHIP2, "-/-", "submitted"))).toBe("tracking_attempts_number_key_check");
  });

  it("the rebuilt claim index keeps the Q6 predicate", async () => {
    const [index] = await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'tracking_attempts_number_claim_uq'`);
    expect(index.indexdef).toContain("(carrier, number_key)");
    expect(index.indexdef).toMatch(/state = ANY \(ARRAY\['verified'::text, 'superseded'::text\]\)\) AND \(number_released_at IS NULL\)/);
  });
});

describe("drizzle/0021 — R4-2: the automatic re-check's columns", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  const seed = seeder(q);
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  it("additive: every new column is nullable or defaulted; an existing writer's insert gets auto_check = false", async () => {
    await seed.twoShipments();
    const [row] = await q(
      `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url) VALUES ($1, '1ZABC', 'UPS', 'u')
       RETURNING carrier_option, auto_check, auto_until, registered_at, last_check_at, last_verdict, evidence`,
      [SHIP]
    );
    expect(row).toEqual({ carrier_option: null, auto_check: false, auto_until: null, registered_at: null, last_check_at: null, last_verdict: null, evidence: null });
  });

  it("an attempt the cron owns has a deadline", async () => {
    await seed.twoShipments();
    expect(await violated(q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, auto_check) VALUES ($1, '1ZABC', 'UPS', 'u', true)`, [SHIP]))).toBe(
      "tracking_attempts_auto_check_check"
    );
    await q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, auto_check, auto_until) VALUES ($1, '1ZABC', 'UPS', 'u', true, now() + interval '72 hours')`, [SHIP]);
  });

  it("the due-set index is over the cron's attempts, oldest-checked first", async () => {
    const [index] = await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'tracking_attempts_auto_check_idx'`);
    expect(index.indexdef).toContain("(last_check_at NULLS FIRST)");
    expect(index.indexdef).toMatch(/WHERE \(auto_check AND \(state = 'submitted'::text\)\)/);
  });
});

describe("drizzle/0021 — refuses to run over a collision 0020 allowed", () => {
  const env = settlementDatabase({ through: "0020" });
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  const seed = seeder(q, false);
  beforeAll(() => env.ready);

  it("two claims that are one number under the canonical key: the migration fails and changes nothing", async () => {
    await seed.twoShipments();
    // Under 0020's `\s` these are two keys; under 0021's they are one.
    await seed.attempt(SHIP, "1Z​ABC");
    await seed.attempt(SHIP2, "1ZABC");
    const error = await env.pg.exec(readFileSync(MIGRATION, "utf8")).then(() => null, (e) => e);
    expect(String(error?.message)).toContain("0021: two attempts claim the same carrier number");
    const keys = await q(`SELECT number_key FROM tracking_attempts ORDER BY number_key`);
    expect(keys.map((k: any) => k.number_key).sort()).toEqual(["1ZABC", "1Z​ABC"].sort());
  });
});
