import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { settlementDatabase } from "./support/settlementDb";

// F4-2 + F4-3 migration (drizzle/0020): payments are an entity a paid
// submission must own; a carrier number's claim outlives its attempt until an
// operator releases it; effects have exactly one owner (shipment or
// registration), a historical effect is never claimable and an unplanned one is
// not tied to a generation; registrations carry their fact version.

const MIGRATION = "drizzle/0020_customer_paths_and_observation.sql";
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

function seeder(q: (s: string, p?: any[]) => Promise<any>) {
  return {
    submission: (id: string, o: { state?: string; charge?: number; intent?: string | null; provenance?: string; paymentId?: string | null; paymentProvenance?: string | null } = {}) =>
      q(
        `INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
           charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
           owed_cents, residual_cents, processing_at, accepted_at, stripe_payment_intent, payment_id, payment_provenance)
         VALUES ('es', 'request', $1, '100', $2, $3, 'refund', 'SELF', 0,0,$4,0,0,-$4::int,$4,0,0,0, now(), now(), $5, $6, $7)`,
        [id, o.state ?? "accepted", o.provenance ?? "agreed", o.charge ?? 0, o.intent ?? null, o.paymentId ?? null, o.paymentProvenance ?? null]
      ),
    registration: () => q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin) VALUES ('es', 'order-record', $1, '100', 'lifecycle')`, [REG]),
    shipment: (id: string, sub: string) =>
      q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, '100', 'lifecycle')
           ON CONFLICT DO NOTHING`, [REG, sub]).then(() =>
        q(`INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id) VALUES ($1, $2, '100', 'SELF', $3)`, [id, sub, REG])
      ),
    attempt: (shipment: string, locator: string, state = "verified") =>
      q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
         VALUES ($1, $2, 'NACEX', 'https://n', $3, ${state === "submitted" ? "NULL, NULL" : "'ops', now()"}) RETURNING id, number_key`,
        [shipment, locator, state]),
  };
}

describe("drizzle/0020 — the database's own invariants", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  const seed = seeder(q);
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  it("a charged agreed submission in processing/accepted must own a payment; a free one must not; legacy is bound at cutover", async () => {
    expect(await violated(seed.submission(SUB, { charge: 500, intent: "pi_1" }))).toBe("return_submissions_paid_has_payment_check");
    const [pay] = await q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('100', 'pi_1', 'portal_checkout') RETURNING id`);
    await seed.submission(SUB, { charge: 500, intent: "pi_1", paymentId: pay.id, paymentProvenance: "paid" });
    expect(await violated(seed.submission(SUB2, { state: "cancelled", charge: 0, paymentId: pay.id, paymentProvenance: "free" }))).toBe(
      "return_submissions_payment_owned_check"
    );
    await seed.submission(SUB2, { charge: 500, provenance: "legacy" });
  });

  it("a payment belongs to its order (composite FK), and an intent is one payment", async () => {
    const [pay] = await q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('999', 'pi_x', 'portal_checkout') RETURNING id`);
    expect(await violated(seed.submission(SUB, { charge: 500, paymentId: pay.id, paymentProvenance: "paid" }))).toBe(
      "return_submissions_payment_fk"
    );
    expect(await violated(q(`INSERT INTO order_payments (order_id, stripe_payment_intent, provenance) VALUES ('999', 'pi_x', 'legacy_evidence')`))).toBe(
      "order_payments_intent_uq"
    );
  });

  it("number_key is generated (whitespace removed, upper-case); the claim survives supersession until released", async () => {
    await seed.submission(SUB);
    await seed.submission(SUB2);
    await seed.registration();
    await seed.shipment(SHIP, SUB);
    await seed.shipment(SHIP2, SUB2);
    const [a] = await seed.attempt(SHIP, " nx 9a ");
    expect(a.number_key).toBe("NX9A");
    expect(await violated(seed.attempt(SHIP2, "NX9A"))).toBe("tracking_attempts_number_claim_uq");
    // A→B: A superseded by B (an override) — still claims its number.
    expect(await violated(q(`UPDATE tracking_attempts SET state = 'superseded' WHERE id = $1`, [a.id]))).toBe(
      "tracking_attempts_superseded_check"
    );
    const [b] = await q(
      `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at, source)
       VALUES ($1, 'OTHER1', 'NACEX', 'https://n', 'submitted', NULL, NULL, 'amphora_override') RETURNING id`,
      [SHIP2]
    );
    await q(`UPDATE tracking_attempts SET state = 'superseded', superseded_by = $2, superseded_at = now() WHERE id = $1`, [a.id, b.id]);
    const SUB3 = "33333333-3333-4333-8333-333333333333";
    const SHIP3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    await seed.submission(SUB3);
    await seed.shipment(SHIP3, SUB3);
    expect(await violated(seed.attempt(SHIP3, "nx9a", "verified"))).toBe("tracking_attempts_number_claim_uq");
    // A submitted (unverified) attempt does not claim.
    await seed.attempt(SHIP3, "NX9A", "submitted");
    expect(await violated(q(`UPDATE tracking_attempts SET number_released_at = now() WHERE id = $1`, [a.id]))).toBe(
      "tracking_attempts_release_check"
    );
    await q(`UPDATE tracking_attempts SET number_released_at = now(), number_released_by = 'ops', number_release_evidence = 'x' WHERE id = $1`, [a.id]);
    await q(`UPDATE tracking_attempts SET state = 'verified', decided_by = 'ops', decided_at = now() WHERE shipment_id = $1`, [SHIP3]);
  });

  it("the number-claim index has exactly lib/trackingAttemptStates.ts's predicate", async () => {
    const { NUMBER_CLAIMING_STATES } = await import("@/lib/trackingAttemptStates");
    const [{ indexdef }] = await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'tracking_attempts_number_claim_uq'`);
    const listed = Array.from(String(indexdef).matchAll(/'([a-z_]+)'::text/g)).map((m) => m[1]).sort();
    expect(listed).toEqual([...NUMBER_CLAIMING_STATES].sort());
    expect(indexdef).toMatch(/number_released_at IS NULL/);
  });

  it("an effect has exactly one owner; a registration effect is a notify, unplanned, unique per command", async () => {
    await seed.submission(SUB);
    await seed.registration();
    await seed.shipment(SHIP, SUB);
    expect(await violated(q(`INSERT INTO shipment_effects (kind, command_key) VALUES ('notify', 'x')`))).toBe("shipment_effects_one_owner_check");
    expect(
      await violated(q(`INSERT INTO shipment_effects (shipment_id, registration_id, order_id, kind, command_key) VALUES ($1, $2, '100', 'notify', 'x')`, [SHIP, REG]))
    ).toBe("shipment_effects_one_owner_check");
    expect(
      await violated(q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key) VALUES ($1, '100', 'amphora_approve', 'x')`, [REG]))
    ).toBe("shipment_effects_one_owner_check");
    expect(
      await violated(q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key) VALUES ($1, '999', 'notify', 'x')`, [REG]))
    ).toBe("shipment_effects_registration_fk");
    await q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key) VALUES ($1, '100', 'notify', 'milestone:received')`, [REG]);
    expect(
      await violated(q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key) VALUES ($1, '100', 'notify', 'milestone:received')`, [REG]))
    ).toBe("shipment_effects_registration_command_uq");
  });

  it("a historical effect is never claimed; an unplanned effect dispatches with no generation, a planned one needs it", async () => {
    await seed.submission(SUB);
    await seed.registration();
    await seed.shipment(SHIP, SUB);
    expect(
      await violated(
        q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, state, claim_token, outcome_at, evidence)
           VALUES ($1, '100', 'notify', 'milestone:collection', 'historical', gen_random_uuid(), now(), '{}')`, [REG])
      )
    ).toBe("shipment_effects_historical_check");
    await q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, state, outcome_at, evidence)
             VALUES ($1, '100', 'notify', 'milestone:collection', 'historical', now(), '{"source":"notification_history"}')`, [REG]);
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, state, claim_token, dispatched_at, request)
             VALUES ($1, 'amphora_approve', 'a', 'dispatched', gen_random_uuid(), now(), '{}')`, [SHIP]);
    expect(
      await violated(
        q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq, state, claim_token, dispatched_at, request)
           VALUES ($1, 'notify', 'label', 1, 'dispatched', gen_random_uuid(), now(), '{}')`, [SHIP])
      )
    ).toBe("shipment_effects_dispatch_check");
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, state, outcome_at) VALUES ($1, 'notify', 'm', 'superseded', now())`, [SHIP]);
  });

  it("registrations carry a fact version from 0; the new investigation causes are accepted", async () => {
    await seed.registration();
    const [r] = await q(`SELECT fact_version, refreshed_at, status_exception FROM parcel_registrations WHERE id = $1`, [REG]);
    expect(r).toEqual({ fact_version: 0, refreshed_at: null, status_exception: null });
    for (const cause of ["stalled_before_receipt", "terminal_conflict"]) {
      await q(`INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, blocked_since)
               VALUES ('reg:' || $1, $1::uuid, '100', $2, now())`, [REG, cause]);
    }
  });
});

describe("drizzle/0020 — the payment backfill on existing rows", () => {
  const env = settlementDatabase({ through: "0018" });
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  beforeAll(() => env.ready);
  afterAll(() => undefined);

  it("binds every paid agreed submission to one payment per intent, marks free ones, leaves legacy for the cutover", async () => {
    const ins = (id: string, state: string, charge: number, intent: string | null, provenance = "agreed") =>
      q(
        `INSERT INTO return_submissions (id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
           charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
           owed_cents, residual_cents, processing_at, accepted_at, stripe_payment_intent)
         VALUES ($1, '100', $2, $5, 'refund', 'SELF', 0,0,$3,0,0,-$3::int,$3,0,0,0, now(), now(), $4)`,
        [id, state, charge, intent, provenance]
      );
    await ins(SUB, "accepted", 500, "pi_1");
    await ins(SUB2, "processing", 0, null);
    await ins("33333333-3333-4333-8333-333333333333", "accepted", 500, "pi_legacy", "legacy");
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    const rows = await q(`SELECT s.id, s.payment_provenance, p.stripe_payment_intent, p.provenance
                            FROM return_submissions s LEFT JOIN order_payments p ON p.id = s.payment_id ORDER BY s.id`);
    expect(rows).toEqual([
      { id: SUB, payment_provenance: "paid", stripe_payment_intent: "pi_1", provenance: "portal_checkout" },
      { id: SUB2, payment_provenance: "free", stripe_payment_intent: null, provenance: null },
      { id: "33333333-3333-4333-8333-333333333333", payment_provenance: null, stripe_payment_intent: null, provenance: null },
    ]);
    // Idempotent: a second run changes nothing and does not fail.
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`SELECT count(*)::int AS n FROM order_payments`)).toEqual([{ n: 1 }]);
  });
});
