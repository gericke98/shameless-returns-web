import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, settlementDatabase } from "./support/settlementDb";

// drizzle/0027 (cm-plan N1): one collection request per parcel, ever, with an
// immutable owner and frozen target; the ask and the one logical
// `milestone:collection` notice are the request's effects. Pinned like the
// other migration tests: every invariant a constraint, re-runnable, in the
// chain right after 0026.

const MIGRATION = "drizzle/0027_collection_requests.sql";
const ORDER = "100";
const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const REG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANGE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const REQ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REQ2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const CONF = "ffffffff-ffff-4fff-8fff-ffffffffffff";

async function violated(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error: any) {
    return String(error?.constraint ?? error?.message);
  }
  return "(no violation)";
}

describe("drizzle/0027 — collection requests", () => {
  const env = settlementDatabase();
  const q = async (s: string, p: any[] = []) => (await env.pg.query<any>(s, p)).rows;
  beforeAll(() => env.ready);
  beforeEach(() => env.reset());

  async function seed() {
    await q(
      `INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, provenance, tender, return_method, return_leg_cents, outbound_leg_cents,
         charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents, stripe_charge_cents, waived_cents,
         owed_cents, residual_cents, processing_at, accepted_at, payment_provenance)
       VALUES ('es', 'request', $1, $2, 'accepted', 'agreed', 'refund', 'AMPHORA', 0,0,0,0,0,0,0,0,0,0, now(), now(), 'free')`,
      [SUB, ORDER]
    );
    await q(`INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, amphora_return_id, amphora_order_id) VALUES ('es', 'order-record', $1, $2, 'lifecycle', 'RET 5', 'SHP 100')`, [REG, ORDER]);
    await q(`INSERT INTO registration_links (registration_id, submission_id, order_id, decided_by) VALUES ($1, $2, $3, 'lifecycle')`, [REG, SUB, ORDER]);
    await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id) VALUES ($1, $2, $3, 'AMPHORA', $4)`, [SHIP, SUB, ORDER, REG]);
  }

  const request = (id: string, extra: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      id, registration_id: REG, order_id: ORDER, owner: "normal", amphora_return_id: "RET 5", amphora_order_id: "SHP 100",
      members: `{${SHIP}}`, ...extra,
    };
    const cols = Object.keys(row);
    return q(`INSERT INTO collection_requests (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  };
  const effect = (kind: string, key: string, req: string | null, owner: "registration" | "shipment" = "registration") =>
    owner === "registration"
      ? q(`INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, collection_request_id) VALUES ($1, $2, $3, $4, $5)`, [REG, ORDER, kind, key, req])
      : q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, collection_request_id) VALUES ($1, $2, $3, $4)`, [SHIP, kind, key, req]);

  it("the parcel records the Amphora order id of its return", async () => {
    await seed();
    expect(await q(`SELECT amphora_order_id FROM parcel_registrations WHERE id = $1`, [REG])).toEqual([{ amphora_order_id: "SHP 100" }]);
  });

  it("one request per parcel, ever — a terminal one included", async () => {
    await seed();
    await request(REQ);
    await q(`UPDATE collection_requests SET state = 'failed', failure = 'ask-refused' WHERE id = $1`, [REQ]);
    expect(await violated(request(REQ2))).toBe("collection_requests_registration_uq");
  });

  it("the owner is explicit: a change owner names its change and its date, a normal one neither", async () => {
    await seed();
    expect(await violated(request(REQ, { owner: "teleport" }))).toBe("collection_requests_owner_check");
    expect(await violated(request(REQ, { requested_date: "2026-12-20" }))).toBe("collection_requests_ownership_check");
    expect(await violated(request(REQ, { owner: "method_change", requested_date: "2026-12-20" }))).toBe("collection_requests_ownership_check");
    expect(await violated(request(REQ, { members: "{}" }))).toBe("collection_requests_members_check");
    expect(await violated(request(REQ, { order_id: "999" }))).toBe("collection_requests_registration_fk");
  });

  it("owner and frozen target never change", async () => {
    await seed();
    await request(REQ);
    for (const set of [`owner = 'method_change'`, `amphora_return_id = 'RET 6'`, `amphora_order_id = 'SHP 1'`, `members = '{}'`, `requested_date = '2026-12-20'`]) {
      await expect(q(`UPDATE collection_requests SET ${set} WHERE id = $1`, [REQ])).rejects.toThrow(/immutable/);
    }
    await q(`UPDATE collection_requests SET state = 'asked', ticket_id = 't', asked_at = now() WHERE id = $1`, [REQ]);
  });

  it("each state carries exactly its own facts", async () => {
    await seed();
    await request(REQ);
    const set = (s: string) => violated(q(`UPDATE collection_requests SET ${s} WHERE id = $1`, [REQ]));
    expect(await set(`state = 'asked'`)).toBe("collection_requests_asked_check");
    expect(await set(`state = 'failed'`)).toBe("collection_requests_failed_check");
    expect(await set(`state = 'failed', failure = 'whatever'`)).toBe("collection_requests_failed_check");
    expect(await set(`state = 'invalidated', invalidated_reason = 'cancelled'`)).toBe("collection_requests_invalidated_check");
    expect(await set(`state = 'invalidated', invalidated_reason = 'oops', invalidated_at = now()`)).toBe("collection_requests_invalidated_check");
    expect(await set(`state = 'confirmed', ticket_id = 't', asked_at = now()`)).toBe("collection_requests_confirmed_check");
    expect(await set(`state = 'teleported'`)).toBe("collection_requests_state_check");
  });

  it("a confirmation names an immutable observation; one that took per request; it is kept through invalidation", async () => {
    await seed();
    await request(REQ, { state: "asked", ticket_id: "t", asked_at: new Date().toISOString() });
    const [{ id: obs }] = await q(
      `INSERT INTO collection_observations (collection_request_id, amphora_order_id, ticket_id, messages) VALUES ($1, 'SHP 100', 't', '[]') RETURNING id`,
      [REQ]
    );
    expect(await violated(q(`INSERT INTO collection_observations (collection_request_id, amphora_order_id, ticket_id, messages) VALUES ($1, 'o', 't', '{}')`, [REQ]))).toMatch(/messages_check/);
    await expect(q(`UPDATE collection_observations SET ticket_id = 'x'`)).rejects.toThrow(/immutable/);
    const confirm = (id: string, state: string, refusal: string | null, observation: string | null = obs) =>
      q(`INSERT INTO collection_confirmations (id, collection_request_id, request, state, refusal, observation_id) VALUES ($1, $2, '{}', $3, $4, $5)`, [id, REQ, state, refusal, observation]);
    expect(await violated(confirm(REQ2, "refused", null))).toBe("collection_confirmations_refusal_check");
    expect(await violated(confirm(REQ2, "confirmed", null, null))).toBe("collection_confirmations_observation_check");
    await confirm(REQ2, "refused", "ticket-not-found", null);
    await confirm(CONF, "confirmed", null);
    expect(await violated(confirm(SUB, "confirmed", null))).toBe("collection_confirmations_one_confirmed");
    await q(`UPDATE collection_requests SET state = 'confirmed', confirmation_id = $2, confirmed_date = '2026-12-20', confirmed_at = now() WHERE id = $1`, [REQ, CONF]);
    await q(`UPDATE collection_requests SET state = 'invalidated', invalidated_reason = 'cancelled', invalidated_at = now() WHERE id = $1`, [REQ]);
    expect(await violated(q(`UPDATE collection_requests SET state = 'failed', failure = 'ask-refused', invalidated_reason = NULL, invalidated_at = NULL WHERE id = $1`, [REQ]))).toBe(
      "collection_requests_confirmed_check"
    );
  });

  it("the ask is the parcel's, owned by its request; one ask and one notice per request", async () => {
    await seed();
    await request(REQ);
    expect(await violated(effect("amphora_pickup", `collection-ask:${REQ}`, null))).toBe("shipment_effects_pickup_owner_check");
    expect(await violated(effect("amphora_pickup", "pickup:x", REQ))).toBe("shipment_effects_pickup_owner_check");
    expect(await violated(effect("amphora_pickup", `collection-ask:${REQ}`, REQ, "shipment"))).toBe("shipment_effects_collection_request_check");
    expect(await violated(effect("notify", "milestone:received", REQ))).toBe("shipment_effects_collection_request_check");
    expect(await violated(effect("amphora_approve", "x", null))).toBe("shipment_effects_one_owner_check");
    await effect("amphora_pickup", `collection-ask:${REQ}`, REQ);
    await effect("notify", "milestone:collection", REQ);
    expect(await violated(effect("amphora_pickup", `collection-ask:${REQ}:2`, REQ))).toBe("shipment_effects_collection_request_uq");
    // A confirmation is told only by a request's notice.
    await q(`INSERT INTO collection_observations (id, collection_request_id, amphora_order_id, ticket_id, messages) VALUES ($1, $2, 'SHP 100', 't', '[]')`, [REQ2, REQ]);
    await q(`INSERT INTO collection_confirmations (id, collection_request_id, request, state, observation_id) VALUES ($1, $2, '{}', 'confirmed', $3)`, [CONF, REQ, REQ2]);
    expect(
      await violated(q(`UPDATE shipment_effects SET collection_confirmation_id = $1 WHERE kind = 'amphora_pickup'`, [CONF]))
    ).toBe("shipment_effects_collection_confirmation_check");
    await q(`UPDATE shipment_effects SET collection_confirmation_id = $1 WHERE kind = 'notify'`, [CONF]);
  });

  it("a change owner is unique per change", async () => {
    await seed();
    await q(
      `INSERT INTO method_changes (id, submission_id, order_id, from_method, to_method, request, requested_by, requested_date, state, shipment_id,
         registration_id, amphora_return_id, amphora_order_id, agreement_version, old_charged_fee_cents, new_charged_fee_cents, settlement,
         amount_cents, new_agreement, committed_at)
       VALUES ($1, $2, $3, 'SELF', 'AMPHORA', '{}', 'test', '2026-12-20', 'committed', $4, $5, 'RET 5', 'SHP 100', 1, 0, 500, 'deduct', 0, '{}', now())`,
      [CHANGE, SUB, ORDER, SHIP, REG]
    );
    await request(REQ, { owner: "method_change", method_change_id: CHANGE, requested_date: "2026-12-20" });
    expect(await q(`SELECT owner, method_change_id FROM collection_requests`)).toEqual([{ owner: "method_change", method_change_id: CHANGE }]);
  });

  it("is in the chain right after 0026, and applying it again changes nothing", async () => {
    const at = MIGRATIONS.indexOf(MIGRATION);
    expect(MIGRATIONS[at - 1]).toBe("drizzle/0026_cancel_commands_and_collection.sql");
    await seed();
    await request(REQ);
    await effect("amphora_pickup", `collection-ask:${REQ}`, REQ);
    await env.pg.exec(readFileSync(MIGRATION, "utf8"));
    expect(await q(`SELECT id, state FROM collection_requests`)).toEqual([{ id: REQ, state: "planned" }]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE collection_request_id = $1`, [REQ])).toEqual([{ n: 1 }]);
  });
});
