import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { FatalError, RetryableError } from "workflow";
import { settlementDatabase } from "./support/settlementDb";
import { ServiceNotConfigured } from "@/lib/server/serviceEnv";
import { ensureEffect, loadEffect, runEffect } from "@/lib/lifecycle/effects";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { systemTarget } from "@/lib/server/identity";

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
  await q(`INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents,
     outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
     stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, accepted_at, lifecycle_generation)
     VALUES ('${SUB}', '100', '${state}', 'refund', 'CORREOS', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(),
             ${state === "accepted" ? "now()" : "NULL"}, ${generation})`);
  await q(`INSERT INTO return_shipments (id, submission_id, order_id, method) VALUES ('${SHIP}', '${SUB}', '100', 'CORREOS')`);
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
        sql`UPDATE return_shipments SET amphora_return_id = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`,
      ],
    });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "RET 42" });
    expect(s.dispatch).not.toHaveBeenCalled();
    expect((await q(`SELECT amphora_return_id FROM return_shipments`))[0].amphora_return_id).toBe("RET 42");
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
        sql`UPDATE return_shipments SET locator = ${o.payload.pdf} WHERE id = ${SHIP} AND ${guard}`,
      ],
    });
    await runEffect(s);
    expect((await q(`SELECT locator FROM return_shipments`))[0].locator).toBe("JVBERi0");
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
    expect(await runEffect(s)).toEqual({ status: "rejected", reason: "invalid postcode" });
    expect(await runEffect(s)).toEqual({ status: "rejected", reason: "invalid postcode" });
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
          sql`UPDATE return_shipments SET locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`,
        ],
      }
    );
    expect(await runEffect(s)).toMatchObject({ status: "rejected" });
    expect((await q(`SELECT locator FROM return_shipments`))[0].locator).toBeNull();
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
        sql`UPDATE return_shipments SET locator = ${o.externalId} WHERE id = ${SHIP} AND ${guard}`,
      ],
    });
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ9ES" });
    expect(s.dispatch).not.toHaveBeenCalled();
    expect(adopt).toHaveBeenCalledWith("PQ9ES");
    expect((await q(`SELECT locator FROM return_shipments`))[0].locator).toBe("PQ9ES");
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
    await resolveEffect(job, id, { verb: "redispatch", by: "santi", evidence: "Correos has no such parcel" }, { write: true });
    const row = await effectRow();
    expect(row).toMatchObject({ state: "undispatched", claim_token: null, resolution: "redispatch", resolved_by: "santi" });
    expect(row.evidence.redispatched_request).toEqual({ to: "customer", parcel: 1 });
    const s = spec(async () => ({ kind: "confirmed", externalId: "PQ2ES", evidence: null }));
    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "PQ2ES" });
    expect(s.dispatch).toHaveBeenCalledTimes(1);
  });
});
