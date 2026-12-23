import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pickupDatabase } from "./support/pickupDb";
import * as S from "@/lib/pickup/proposalStates";

// Mechanism 3 (plan 2026-12-23-f4-pickup-integration.md §5.3): ONE authority
// for every question asked of `pickup_proposals.state`. The vocabulary is the
// migration's; every question's answer is listed here, state by state, and
// the SQL and TypeScript forms of each are run against a real Postgres.

const env = pickupDatabase();
beforeAll(async () => {
  await env.ready;
});
afterAll(async () => {
  await env.pg.close();
});
beforeEach(async () => {
  await env.reset();
});

const literalsIn = (list: string) => Array.from(list.matchAll(/'([^']*)'/g)).map((m) => m[1]);
const migration = readFileSync("drizzle/0016c_outbound_pickup.sql", "utf8");

// The answer to every question, for every state (the matrix is the spec).
const MATRIX: Array<[string, (p?: SQL) => SQL, (state: string) => boolean, string[]]> = [
  ["live entitlement slot", S.occupiesLiveSlot, S.isLiveSlot,
    ["proposed", "approved", "claimed", "dispatched", "accepted", "uncertain"]],
  ["accepted notice", S.acceptedNotice, S.isAcceptedNotice, ["accepted"]],
  ["admin visibility", S.adminVisible, S.isAdminVisible,
    ["proposed", "approved", "claimed", "dispatched", "accepted", "rejected", "uncertain"]],
  ["supersedable undispatched version", S.supersedable, S.isSupersedable, ["proposed", "approved", "claimed"]],
  ["approval eligibility", S.approvable, S.isApprovable, ["proposed"]],
  ["claim: a fresh approved version", S.claimableFresh, S.isClaimableFresh, ["approved"]],
  ["claim held (take-over, dispatch, invalidation)", S.claimHeld, S.isClaimHeld, ["claimed"]],
  ["pending outcome", S.pendingOutcome, S.isPendingOutcome, ["dispatched"]],
  ["morning digest", S.morningDigest, S.isMorningDigest, ["proposed", "approved"]],
  ["due unsent digest", S.dueUnsent, S.isDueUnsent, ["proposed", "approved", "claimed"]],
  ["activation membership", S.activationMember, S.isActivationMember, ["proposed", "approved", "claimed", "dispatched"]],
];

/** One proposal per state, each on its own entitlement (the live-slot index allows one live version per entitlement). */
async function onePerState(): Promise<void> {
  await env.pg.exec(`INSERT INTO outbound_orders (amphora_order_id) VALUES ('SHP 1')`);
  for (const [i, state] of S.PROPOSAL_STATES.entries()) {
    const purpose = i % 2 === 0 ? "first" : "reminder";
    const order = `SHP ${Math.floor(i / 2) + 1}`;
    await env.pg.query(`INSERT INTO outbound_orders (amphora_order_id) VALUES ($1) ON CONFLICT DO NOTHING`, [order]);
    const ent = randomUUID();
    await env.pg.query(`INSERT INTO pickup_entitlements (id, amphora_order_id, purpose) VALUES ($1, $2, $3)`, [ent, order, purpose]);
    await env.pg.query(
      `INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash, carrier_url, send_on, state)
       VALUES ($1, $2, 1, 'r@example.com', 'es', '{}'::jsonb, 'h', 'u', '2026-12-20', $3)`,
      [randomUUID(), ent, state]
    );
  }
}

describe("pickup proposal states (one authority)", () => {
  it("the vocabulary is exactly drizzle/0016c's pickup_proposals state CHECK", () => {
    const check = migration.match(/state text NOT NULL DEFAULT 'proposed' CHECK \(state IN \(([^)]*)\)\)/);
    expect(check).not.toBeNull();
    expect(literalsIn(check![1])).toEqual([...S.PROPOSAL_STATES]);
  });

  it("the live-slot predicate is exactly the partial index's predicate", () => {
    const index = migration.match(/pickup_proposals_one_live\s+ON pickup_proposals \(entitlement_id\) WHERE ([^;]*);/);
    expect(index).not.toBeNull();
    expect(S.ONE_LIVE_INDEX_PREDICATE).toBe(index![1].trim());
  });

  it("every question answers exactly its states (TypeScript), and every state is classified by the live slot", () => {
    for (const [, , ts, states] of MATRIX) {
      expect(S.PROPOSAL_STATES.filter(ts)).toEqual(states);
    }
    // Rejected releases the slot but stays visible; accepted and uncertain keep the slot.
    expect(S.isLiveSlot("rejected")).toBe(false);
    expect(S.isAdminVisible("rejected")).toBe(true);
    expect(S.isLiveSlot("accepted") && S.isLiveSlot("uncertain")).toBe(true);
    expect(S.isLiveSlot("superseded") || S.isAdminVisible("superseded")).toBe(false);
    // A name outside the vocabulary answers no to every question.
    for (const [, , ts] of MATRIX) expect(ts("cancelled")).toBe(false);
  });

  it("each SQL predicate selects exactly the states its TypeScript twin answers yes for, aliased and unqualified", async () => {
    await onePerState();
    for (const [name, pred, ts] of MATRIX) {
      const aliased = await env.readQuery(sql`SELECT p.state FROM pickup_proposals p WHERE ${pred(sql`p`)} ORDER BY p.state`);
      const bare = await env.readQuery(sql`SELECT state FROM pickup_proposals WHERE ${pred()} ORDER BY state`);
      const expected = [...S.PROPOSAL_STATES].filter(ts).sort();
      expect(aliased.rows.map((r: any) => r.state), name).toEqual(expected);
      expect(bare.rows.map((r: any) => r.state), name).toEqual(expected);
    }
  });

  it("an outcome is recorded only as one of the three outcome states", async () => {
    expect([...S.OUTCOME_STATES]).toEqual(["accepted", "rejected", "uncertain"]);
    await onePerState();
    for (const kind of S.OUTCOME_STATES) {
      const { rows } = await env.readQuery(sql`SELECT state FROM pickup_proposals WHERE ${S.recordedAs(kind)}`);
      expect(rows.map((r: any) => r.state)).toEqual([kind]);
    }
    expect(() => S.recordedAs("superseded" as any)).toThrow();
  });

  it("ON CONFLICT with the shared predicate infers the real partial index: rejected and superseded release the slot, accepted and uncertain hold it", async () => {
    await env.pg.exec(`INSERT INTO outbound_orders (amphora_order_id) VALUES ('SHP 1')`);
    const ent = randomUUID();
    await env.pg.query(`INSERT INTO pickup_entitlements (id, amphora_order_id, purpose) VALUES ($1, 'SHP 1', 'first')`, [ent]);
    const insert = async () => {
      const [rows] = await env.transact([
        sql`INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash, carrier_url, send_on)
            VALUES (${randomUUID()}, ${ent}, 1, 'r@example.com', 'es', '{}'::jsonb, 'h', 'u', '2026-12-20')
            ON CONFLICT (entitlement_id) WHERE ${S.oneLiveConflictTarget()} DO NOTHING RETURNING id`,
      ] as any);
      return rows.length;
    };
    expect(await insert()).toBe(1);
    expect(await insert()).toBe(0); // proposed holds the slot
    for (const [state, holds] of [["rejected", false], ["superseded", false], ["accepted", true], ["uncertain", true]] as const) {
      await env.pg.query(`UPDATE pickup_proposals SET state = 'superseded' WHERE entitlement_id = $1`, [ent]);
      expect(await insert()).toBe(1);
      await env.pg.query(`UPDATE pickup_proposals SET state = $2 WHERE entitlement_id = $1 AND state = 'proposed'`, [ent, state]);
      expect(await insert(), state).toBe(holds ? 0 : 1);
      await env.pg.query(`UPDATE pickup_proposals SET state = 'superseded' WHERE entitlement_id = $1 AND state = 'proposed'`, [ent]);
    }
  });
});
