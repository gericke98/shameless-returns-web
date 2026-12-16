import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { FatalError, RetryableError } from "workflow";
import { settlementDatabase } from "./support/settlementDb";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";
import { ensureEffect, loadEffect, runEffect } from "@/lib/lifecycle/effects";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { systemTarget } from "@/lib/server/identity";
import { insertShipment } from "./support/parcelShipment";

// The effect engine (lib/lifecycle/effects.ts) against the REAL 0017 SQL on
// PGlite: the claim is the only thing that lets a provider be called, and a
// dispatched effect with no outcome is never sent again.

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

const job = systemTarget("resolve-effect");

const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const scope = { submissionId: SUB, orderId: "100", generation: 1, job: systemTarget("100", "return-lifecycle") };
const ref = { shipmentId: SHIP, kind: "correos_label" as const, commandKey: "" };
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

async function seed(state = "processing", generation = 1) {
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
     outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
     stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, accepted_at, lifecycle_generation)
     VALUES ('es', 'request', '${SUB}', '100', '${state}', 'refund', 'CORREOS', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(),
             ${state === "accepted" ? "now()" : "NULL"}, ${generation})`);
  await insertShipment(q, { id: SHIP, submissionId: SUB, orderId: "100", method: "CORREOS" });
  await ensureEffect(scope, ref);
}

const effectRow = async () => (await q(`SELECT * FROM shipment_effects WHERE shipment_id = '${SHIP}'`))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`)).map((r) => r.dedupe_key);

const spec = (dispatch: (req: any, id: string) => Promise<any>, over: Record<string, unknown> = {}) => ({
  ref,
  scope,
  prepare: async () => ({ to: "customer", parcel: 1 }),
  dispatch: vi.fn(dispatch),
  ...over,
});

describe("runEffect", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
  });

  it("dispatches once, records the outcome, and answers from the row afterwards", async () => {
    await seed();
    const s = spec(async () => ({ kind: "confirmed", externalId: "PQ1ES", evidence: { ok: 1 } }));
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ1ES" });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ1ES" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
    const row = await effectRow();
    expect(row).toMatchObject({ state: "confirmed", external_id: "PQ1ES", generation: 1 });
    expect(row.request).toEqual({ to: "customer", parcel: 1 });
  });

  it("re-entry after a crash mid-dispatch never sends again: it becomes unknown and alerts", async () => {
    await seed();
    // The earlier attempt claimed and died before recording anything.
    await q(`UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 1,
               request = '{"x":1}'::jsonb, dispatched_at = now()`);
    const s = spec(async () => ({ kind: "confirmed", externalId: "SECOND", evidence: null }));
    expect(await runEffect(s)).toMatchObject({ status: "unknown" });
    expect(s.dispatch).not.toHaveBeenCalled();
    expect((await effectRow()).state).toBe("unknown");
    expect(await alerts()).toEqual([`effect-unknown:${(await effectRow()).id}`]);
    // And asking again changes nothing.
    expect(await runEffect(s)).toMatchObject({ status: "unknown" });
    expect(s.dispatch).not.toHaveBeenCalled();
  });

  it("re-entry reconciles from provider evidence when the provider has a correlation key", async () => {
    await seed();
    await q(`UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 1,
               request = '{"x":1}'::jsonb, dispatched_at = now()`);
    const s = spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null }), {
      reconcile: async () => ({ kind: "confirmed", externalId: "RET 42", evidence: { found: true } }),
      onConfirmed: (o: any, guard: any) => [
        sql`UPDATE parcel_registrations r SET amphora_return_id = ${o.externalId} FROM return_shipments sh WHERE sh.registration_id = r.id AND sh.id = ${SHIP} AND ${guard}`,
      ],
    });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "RET 42" });
    expect(s.dispatch).not.toHaveBeenCalled();
    expect((await q(`SELECT amphora_return_id FROM parcel_registrations`))[0].amphora_return_id).toBe("RET 42");
  });

  it("a provider answer that may have happened is unknown, never retried", async () => {
    await seed();
    const s = spec(async () => {
      throw new Error("socket hang up");
    });
    expect(await runEffect(s)).toMatchObject({ status: "unknown" });
    expect(await runEffect(s)).toMatchObject({ status: "unknown" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
    expect((await effectRow()).last_error).toMatch(/socket hang up/);
  });

  it("an ambiguous answer from a provider with a correlation key is read back at once", async () => {
    await seed();
    const reconcile = vi.fn(async () => ({ kind: "confirmed" as const, externalId: "RET 7", evidence: { read: 1 } }));
    const s = spec(async () => ({ kind: "ambiguous", reason: "504 after send" }), { reconcile });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "RET 7" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(await alerts()).toEqual([]);
  });

  it("payload reaches the domain writes but is not stored as evidence", async () => {
    await seed();
    const s = spec(async () => ({ kind: "confirmed", externalId: "PQ1ES", evidence: { code: 0 }, payload: { pdf: "JVBERi0" } }), {
      onConfirmed: (o: any, guard: any) => [
        sql`UPDATE return_shipments SET last_tracking_locator = ${o.payload.pdf} WHERE id = ${SHIP} AND ${guard}`,
      ],
    });
    await runEffect(s);
    expect((await q(`SELECT last_tracking_locator FROM return_shipments`))[0].last_tracking_locator).toBe("JVBERi0");
    expect((await effectRow()).evidence).toEqual({ code: 0 });
  });

  it("provably not sent: the claim is released and the step retries", async () => {
    await seed();
    let calls = 0;
    const s = spec(async () =>
      ++calls === 1 ? { kind: "not-sent", reason: "429" } : { kind: "confirmed", externalId: "OK", evidence: null }
    );
    await expect(runEffect(s)).rejects.toSatisfy((e: unknown) => RetryableError.is(e));
    expect((await effectRow())).toMatchObject({ state: "undispatched", claim_token: null, last_error: "not-sent: 429" });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "OK" });
  });

  it("a refusal is recorded as rejected", async () => {
    await seed();
    const s = spec(async () => ({ kind: "rejected", reason: "invalid postcode", evidence: { code: 7 } }));
    expect(await runEffect(s)).toEqual({ status: "rejected", reason: "invalid postcode", state: "rejected" });
    expect(await runEffect(s)).toEqual({ status: "rejected", reason: "invalid postcode", state: "rejected" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
  });

  it("a stale generation cannot claim (R1)", async () => {
    await seed("processing", 2);
    const s = spec(async () => ({ kind: "confirmed", externalId: "X", evidence: null }));
    await expect(runEffect(s)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(s.dispatch).not.toHaveBeenCalled();
    expect((await effectRow()).state).toBe("undispatched");
  });

  it("a submission that is no longer active cannot dispatch", async () => {
    await seed();
    await q(`UPDATE return_submissions SET state = 'failed', failed_at = now(), failed_reason = 'x'`);
    const s = spec(async () => ({ kind: "confirmed", externalId: "X", evidence: null }));
    await expect(runEffect(s)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(s.dispatch).not.toHaveBeenCalled();
  });

  it("D3: a service not configured here stays undispatched, alerts, and ends the run", async () => {
    await seed();
    const s = spec(async () => ({ kind: "confirmed", externalId: "X", evidence: null }), {
      prepare: async () => {
        throw new ServiceNotConfigured("correos" as any, ["CORREOS_USER"]);
      },
    });
    await expect(runEffect(s)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(s.dispatch).not.toHaveBeenCalled();
    expect(await effectRow()).toMatchObject({ state: "undispatched", last_error: "not-configured:correos" });
    expect((await alerts())[0]).toMatch(/^effect-not-configured:/);
  });

  it("domain writes land only while the claim holds", async () => {
    await seed();
    const s = spec(
      async () => {
        // An operator resolves the effect while the call is in flight.
        await q(`UPDATE shipment_effects SET state = 'resolved', resolution = 'rejected', resolved_by = 'ops',
                   resolved_at = now(), outcome_at = now()`);
        return { kind: "confirmed", externalId: "LATE", evidence: null };
      },
      {
        onConfirmed: (o: any, guard: any) => [
          sql`UPDATE return_shipments SET last_tracking_locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`,
        ],
      }
    );
    expect(await runEffect(s)).toMatchObject({ status: "rejected" });
    expect((await q(`SELECT last_tracking_locator FROM return_shipments`))[0].last_tracking_locator).toBeNull();
  });

  it("an effect of another submission's shipment is invisible", async () => {
    await seed();
    expect(await loadEffect({ ...scope, submissionId: "99999999-9999-4999-8999-999999999999" }, ref)).toBeNull();
    expect(await loadEffect({ ...scope, orderId: "200" }, ref)).toBeNull();
  });
});

describe("resolveEffect (an operator decides an unknown effect)", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
  });

  async function unknownEffect() {
    await seed();
    const s = spec(async () => ({ kind: "ambiguous", reason: "timeout after send" }));
    await runEffect(s);
    return (await effectRow()).id as string;
  }

  it("decides only an unknown effect, names who and why, and dry-runs by default", async () => {
    await seed();
    const id = (await effectRow()).id;
    expect(await resolveEffect(job, id, { verb: "rejected", by: "santi", evidence: "x" }, { write: true })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/undispatched, not unknown/),
    });
    await env.reset();
    const uid = await unknownEffect();
    expect(await resolveEffect(job, uid, { verb: "rejected", by: "", evidence: "x" }, { write: true })).toMatchObject({ ok: false });
    expect(await resolveEffect(job, uid, { verb: "rejected", by: "santi", evidence: " " }, { write: true })).toMatchObject({ ok: false });
    expect(await resolveEffect(job, uid, { verb: "rejected", by: "santi", evidence: "none at Correos" }, { write: false })).toMatchObject({
      ok: true,
      written: false,
    });
    expect((await effectRow()).state).toBe("unknown");
  });

  it("confirmed: the next run adopts it by reading the provider, and never sends", async () => {
    const id = await unknownEffect();
    await resolveEffect(job, id, { verb: "confirmed", externalId: "PQ9ES", by: "santi", evidence: "in Correos portal" }, { write: true });
    expect(await effectRow()).toMatchObject({ state: "resolved", resolution: "confirmed", external_id: "PQ9ES", resolved_by: "santi" });
    const adopt = vi.fn(async (externalId: string) => ({ externalId, evidence: { read: true } }));
    const s = spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null }), {
      adopt,
      onConfirmed: (o: any, guard: any) => [
        sql`UPDATE return_shipments SET last_tracking_locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`,
      ],
    });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ9ES" });
    expect(s.dispatch).not.toHaveBeenCalled();
    expect(adopt).toHaveBeenCalledWith("PQ9ES", expect.anything());
    expect((await q(`SELECT last_tracking_locator FROM return_shipments`))[0].last_tracking_locator).toBe("PQ9ES");
  });

  it("rejected: final, the run gets a rejection", async () => {
    const id = await unknownEffect();
    await resolveEffect(job, id, { verb: "rejected", by: "santi", evidence: "nothing at Correos" }, { write: true });
    const s = spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null }));
    expect(await runEffect(s)).toMatchObject({ status: "rejected" });
    expect(s.dispatch).not.toHaveBeenCalled();
  });

  it("redispatch: back to undispatched with the old request kept as evidence; the next run sends", async () => {
    const id = await unknownEffect();
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '31 minutes'`); // past the send fence (§1a)
    await resolveEffect(job, id, { verb: "redispatch", by: "santi", evidence: "Correos has no such parcel" }, { write: true });
    const row = await effectRow();
    expect(row).toMatchObject({ state: "undispatched", claim_token: null, resolution: "redispatch", resolved_by: "santi" });
    expect(row.evidence.redispatched_request).toEqual({ to: "customer", parcel: 1 });
    const s = spec(async () => ({ kind: "confirmed", externalId: "PQ2ES", evidence: null }));
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ2ES" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
  });
});

// ── T7 §1a: the send fence ─────────────────────────────────────────────────
describe("send fence (T7 §1a)", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
  });

  /** An earlier invocation claimed; a re-entry finds it dispatched and marks it unknown. */
  async function unknownAfterReentry() {
    await seed();
    await q(`UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 1,
               request = '{"x":1}'::jsonb, dispatched_at = now()`);
    expect(await runEffect(spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null })))).toMatchObject({
      status: "unknown",
    });
    return (await effectRow()).id as string;
  }

  it("--redispatch is refused inside dispatched_at + 30 min, read from the row; allowed after it", async () => {
    const id = await unknownAfterReentry();
    const decide = () => resolveEffect(job, id, { verb: "redispatch", by: "santi", evidence: "nothing at Correos" }, { write: true });
    expect(await decide()).toMatchObject({ ok: false, reason: expect.stringMatching(/sender may still be alive/) });
    expect((await effectRow()).state).toBe("unknown");
    // 29 minutes in: still inside.
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '29 minutes'`);
    expect(await decide()).toMatchObject({ ok: false });
    expect((await effectRow()).state).toBe("unknown");
    // 30 minutes and a second: outside.
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '1801 seconds'`);
    expect(await decide()).toMatchObject({ ok: true, written: true });
    expect((await effectRow()).state).toBe("undispatched");
  });

  it("the fence is in the UPDATE itself: a row read outside the fence but re-dispatched since is not reset", async () => {
    const id = await unknownAfterReentry();
    await q(`UPDATE shipment_effects SET dispatched_at = now() - interval '31 minutes'`);
    // Between the read and the write, a fresh dispatch of the same row happened.
    const original = env.readQuery;
    let raced = false;
    (env as any).readQuery = async (s: any) => {
      const out = await original(s);
      if (!raced) {
        raced = true;
        await q(`UPDATE shipment_effects SET dispatched_at = now()`);
      }
      return out;
    };
    try {
      expect(await resolveEffect(job, id, { verb: "redispatch", by: "santi", evidence: "x" }, { write: true })).toMatchObject({ ok: false });
    } finally {
      (env as any).readQuery = original;
    }
    expect((await effectRow()).state).toBe("unknown");
  });

  it("a slow-but-alive claimant's confirmed lands over `unknown`: state, domain writes and applied_at", async () => {
    await seed();
    const late = spec(
      async () => {
        // While this sender is still in its call, a re-entry (another
        // invocation of the step) marks the row unknown.
        await runEffect(spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null })));
        expect((await effectRow()).state).toBe("unknown");
        return { kind: "confirmed", externalId: "PQ7ES", evidence: { late: true } };
      },
      { onConfirmed: (o: any, guard: any) => [sql`UPDATE return_shipments SET last_tracking_locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`] }
    );
    expect(await runEffect(late)).toMatchObject({ status: "confirmed", externalId: "PQ7ES" });
    const row = await effectRow();
    expect(row).toMatchObject({ state: "confirmed", external_id: "PQ7ES" });
    expect(row.applied_at).not.toBeNull();
    expect((await q(`SELECT last_tracking_locator FROM return_shipments`))[0].last_tracking_locator).toBe("PQ7ES");
  });

  it("a slow claimant's rejection also clears `unknown`", async () => {
    await seed();
    const late = spec(async () => {
      await runEffect(spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null })));
      return { kind: "rejected", reason: "invalid postcode", evidence: null };
    });
    expect(await runEffect(late)).toEqual({ status: "rejected", reason: "invalid postcode", state: "rejected" });
    expect((await effectRow()).state).toBe("rejected");
  });

  it("a claimant's outcome never overwrites an operator's resolution", async () => {
    await seed();
    const late = spec(
      async () => {
        await runEffect(spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null })));
        const id = (await effectRow()).id;
        await resolveEffect(job, id, { verb: "rejected", by: "santi", evidence: "nothing at Correos" }, { write: true });
        return { kind: "confirmed", externalId: "LATE", evidence: null };
      },
      { onConfirmed: (o: any, guard: any) => [sql`UPDATE return_shipments SET last_tracking_locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`] }
    );
    expect(await runEffect(late)).toMatchObject({ status: "rejected", state: "resolved" });
    expect(await effectRow()).toMatchObject({ state: "resolved", resolution: "rejected", external_id: null, applied_at: null });
    expect((await q(`SELECT last_tracking_locator FROM return_shipments`))[0].last_tracking_locator).toBeNull();
  });
});

// ── T7 §1b: refused ────────────────────────────────────────────────────────
describe("refused (T7 §1b)", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
  });

  const refusing = (dispatch = async () => ({ kind: "confirmed", externalId: "SENT", evidence: null })) =>
    spec(dispatch, {
      prepare: vi.fn(async () => {
        throw new FatalError("submission x: no SKUs resolved for its lines");
      }),
    });

  it("a FatalError from prepare is a permanent refusal: refused, alerted, never dispatched", async () => {
    await seed();
    const s = refusing();
    expect(await runEffect(s)).toEqual({ status: "rejected", reason: "submission x: no SKUs resolved for its lines", state: "refused" });
    expect(await runEffect(s)).toMatchObject({ status: "rejected", state: "refused" });
    expect(s.prepare).toHaveBeenCalledTimes(1);
    expect(s.dispatch).not.toHaveBeenCalled();
    const row = await effectRow();
    expect(row).toMatchObject({ state: "refused", last_error: "submission x: no SKUs resolved for its lines", claim_token: null });
    expect(await alerts()).toEqual([`effect-refused:${row.id}`]);
  });

  it("a stale generation cannot record a refusal either", async () => {
    await seed("processing", 2);
    await expect(runEffect(refusing())).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect((await effectRow()).state).toBe("undispatched");
    expect(await alerts()).toEqual([]);
  });

  it("--redispatch takes a refused effect at once (nothing was sent, no fence); --confirmed/--rejected do not", async () => {
    await seed();
    await runEffect(refusing());
    const id = (await effectRow()).id;
    expect(await resolveEffect(job, id, { verb: "confirmed", externalId: "X", by: "santi", evidence: "x" }, { write: true })).toMatchObject({ ok: false });
    expect(await resolveEffect(job, id, { verb: "rejected", by: "santi", evidence: "x" }, { write: true })).toMatchObject({ ok: false });
    expect(await resolveEffect(job, id, { verb: "redispatch", by: "santi", evidence: "SKU fixed" }, { write: true })).toMatchObject({ ok: true, written: true });
    expect(await effectRow()).toMatchObject({ state: "undispatched", resolution: "redispatch" });
    const s = spec(async () => ({ kind: "confirmed", externalId: "RET 1", evidence: null }));
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "RET 1" });
  });
});

// ── Codex #1: a state change and its alert commit together ─────────────────
// A failing outbox insert stands in for any crash between the two: under the
// old code the state committed first and the alert was lost.
describe("a state change and its ops alert are one commit (Codex #1)", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
    await q(`DROP TRIGGER IF EXISTS outbox_down ON ops_alerts`);
  });
  const outboxDown = () =>
    env.pg.exec(`CREATE OR REPLACE FUNCTION outbox_down() RETURNS trigger LANGUAGE plpgsql AS $$
                   BEGIN RAISE EXCEPTION 'outbox down'; END $$;
                 CREATE TRIGGER outbox_down BEFORE INSERT ON ops_alerts FOR EACH ROW EXECUTE FUNCTION outbox_down();`);
  const outboxUp = () => q(`DROP TRIGGER IF EXISTS outbox_down ON ops_alerts`);

  it("refused: no alert, no refusal — the effect stays undispatched and the step retries; then both land", async () => {
    await seed();
    const s = spec(async () => ({ kind: "confirmed", externalId: "X", evidence: null }), {
      prepare: async () => {
        throw new FatalError("no SKUs resolved");
      },
    });
    await outboxDown();
    await expect(runEffect(s)).rejects.toThrow(/outbox down/);
    expect(await effectRow()).toMatchObject({ state: "undispatched" });
    expect(await alerts()).toEqual([]);
    await outboxUp();
    expect(await runEffect(s)).toMatchObject({ status: "rejected", state: "refused" });
    expect(await alerts()).toEqual([`effect-refused:${(await effectRow()).id}`]);
    expect(s.dispatch).not.toHaveBeenCalled();
  });

  it("(T9.4 e, f) a notify rejection alerts once, keeps the submission, and a step retry queues no second alert", async () => {
    await seed();
    const notify = { shipmentId: SHIP, kind: "notify" as const, commandKey: "label" };
    await ensureEffect(scope, notify);
    const s = spec(async () => ({ kind: "rejected", reason: "Postmark 406: inactive recipient", evidence: { code: 406 } }), { ref: notify });
    expect(await runEffect(s)).toMatchObject({ status: "rejected", state: "rejected" });
    expect(await runEffect(s)).toMatchObject({ status: "rejected", state: "rejected" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
    const id = (await q(`SELECT id FROM shipment_effects WHERE kind = 'notify'`))[0].id;
    expect(await alerts()).toEqual([`effect-rejected:${id}`]);
    expect((await q(`SELECT state FROM return_submissions`))[0].state).toBe("processing");
    const [{ body }] = await q(`SELECT body FROM ops_alerts`);
    expect(body).toContain("The rest of the return carries on");
  });

  it("(T9.4) a rejection whose alert cannot be queued commits nothing: the row stays dispatched", async () => {
    await seed();
    await outboxDown();
    const s = spec(async () => ({ kind: "rejected", reason: "Bad CP", evidence: null }));
    await expect(runEffect(s)).rejects.toThrow(/outbox down/);
    expect((await effectRow()).state).toBe("dispatched");
    expect(await alerts()).toEqual([]);
  });

  it("unknown: a re-entry that cannot queue its alert leaves the row dispatched for the next attempt", async () => {
    await seed();
    await q(`UPDATE shipment_effects SET state = 'dispatched', claim_token = gen_random_uuid(), generation = 1,
               request = '{"x":1}'::jsonb, dispatched_at = now()`);
    const s = spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null }));
    await outboxDown();
    await expect(runEffect(s)).rejects.toThrow(/outbox down/);
    expect((await effectRow()).state).toBe("dispatched");
    await outboxUp();
    expect(await runEffect(s)).toMatchObject({ status: "unknown" });
    expect(await alerts()).toEqual([`effect-unknown:${(await effectRow()).id}`]);
    expect(s.dispatch).not.toHaveBeenCalled();
  });

  it("not configured: last_error and its alert land together", async () => {
    await seed();
    const s = spec(async () => ({ kind: "confirmed", externalId: "X", evidence: null }), {
      prepare: async () => {
        throw new ServiceNotConfigured("correos" as any, ["CORREOS_USER"]);
      },
    });
    await outboxDown();
    await expect(runEffect(s)).rejects.toThrow(/outbox down/);
    expect(await effectRow()).toMatchObject({ state: "undispatched", last_error: null });
    await outboxUp();
    await expect(runEffect(s)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(await effectRow()).toMatchObject({ last_error: "not-configured:correos" });
    expect(await alerts()).toEqual([`effect-not-configured:${(await effectRow()).id}`]);
  });

  it("a change that did not happen queues nothing (the alert is conditional on the change)", async () => {
    await seed("processing", 2); // generation 1 no longer owns it: the refusal loses
    const s = spec(async () => ({ kind: "confirmed", externalId: "X", evidence: null }), {
      prepare: async () => {
        throw new FatalError("no SKUs resolved");
      },
    });
    await expect(runEffect(s)).rejects.toSatisfy((e: unknown) => FatalError.is(e));
    expect(await alerts()).toEqual([]);
  });
});

// ── T7 §1c + N3: applied_at ────────────────────────────────────────────────
describe("applied_at (T7 §1c, N3)", () => {
  beforeAll(async () => {
    await env.ready;
  });
  beforeEach(async () => {
    await env.reset();
  });

  async function operatorConfirmed() {
    await seed();
    await runEffect(spec(async () => ({ kind: "ambiguous", reason: "timeout after send" })));
    const id = (await effectRow()).id;
    await resolveEffect(job, id, { verb: "confirmed", externalId: "PQ9ES", by: "santi", evidence: "in Correos portal" }, { write: true });
    expect((await effectRow()).applied_at).toBeNull();
  }

  it("a dispatched confirmation is applied in the same transaction", async () => {
    await seed();
    await runEffect(spec(async () => ({ kind: "confirmed", externalId: "PQ1ES", evidence: null })));
    expect((await effectRow()).applied_at).not.toBeNull();
  });

  it("an operator's confirmation is applied once by the next run, with its domain writes, keeping the audit", async () => {
    await operatorConfirmed();
    const adopt = vi.fn(async (externalId: string) => ({ externalId, evidence: { read: true } }));
    const writes = vi.fn((o: any, guard: any) => [sql`UPDATE return_shipments SET last_tracking_locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`]);
    const s = spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null }), { adopt, onConfirmed: writes });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ9ES" });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ9ES" });
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(1);
    const row = await effectRow();
    expect(row.applied_at).not.toBeNull();
    expect(row.evidence.operator).toMatchObject({ decision: "confirmed", by: "santi" });
    expect((await q(`SELECT last_tracking_locator FROM return_shipments`))[0].last_tracking_locator).toBe("PQ9ES");
    expect(s.dispatch).not.toHaveBeenCalled();
  });

  it("N3: a kind with no onConfirmed (notify, approve) is marked applied too — never left unfinished", async () => {
    await operatorConfirmed();
    const s = spec(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null })); // no adopt, no onConfirmed
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ9ES" });
    expect((await effectRow()).applied_at).not.toBeNull();
    expect(s.dispatch).not.toHaveBeenCalled();
  });
});
