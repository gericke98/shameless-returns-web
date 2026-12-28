import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { FatalError } from "workflow";
import { settlementDatabase } from "./support/settlementDb";
import { ensureEffect, runEffect } from "@/lib/lifecycle/effects";
import { lifecycleCandidates } from "@/lib/lifecycle/recovery";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { systemTarget } from "@/lib/server/identity";
import { insertShipment } from "./support/parcelShipment";

// F4-1 T9.3 (F2 + R1-4): every confirmed answer is APPLIED before it is
// returned, and an adoption is bound to ONE operator decision (resolution_id).
// Real engine, real resolveEffect, real recovery SQL, real 0017 on PGlite.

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

const operator = systemTarget("resolve-effect");
const SUB = "11111111-1111-4111-8111-111111111111";
const SHIP = "33333333-3333-4333-8333-333333333333";
const scope = { submissionId: SUB, orderId: "100", generation: 1, job: systemTarget("100", "return-lifecycle") };
const ref = { shipmentId: SHIP, kind: "amphora_create" as const, commandKey: "" };
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

async function seed() {
  await q(`INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
     outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
     stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation)
     VALUES ('es', 'request', '${SUB}', '100', 'processing', 'refund', 'AMPHORA', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
             now() - interval '10 minutes', 1)`);
  await insertShipment(q, { id: SHIP, submissionId: SUB, orderId: "100", method: "AMPHORA" });
  await ensureEffect(scope, ref);
  await q(`UPDATE shipment_effects SET seq = 2 WHERE kind = 'amphora_create'`);
}
const row = async () => (await q(`SELECT * FROM shipment_effects WHERE kind = 'amphora_create'`))[0];
const alerts = async () => (await q(`SELECT dedupe_key FROM ops_alerts ORDER BY created_at, dedupe_key`)).map((r) => r.dedupe_key);
const amphoraId = async () => (await q(`SELECT amphora_return_id FROM parcel_registrations`))[0].amphora_return_id;

/** The provider spec: onConfirmed writes the Amphora return id, guarded. */
const spec = (over: Record<string, unknown> = {}): any => ({
  ref,
  scope,
  prepare: async () => ({ order: "100" }),
  dispatch: vi.fn(async () => ({ kind: "confirmed", externalId: "NEVER", evidence: null })),
  adopt: vi.fn(async (externalId: string) => ({ externalId, evidence: { read: externalId } })),
  onConfirmed: (o: any, guard: any) => [
    sql`UPDATE parcel_registrations r SET amphora_return_id = ${o.externalId} FROM return_shipments sh WHERE sh.registration_id = r.id AND sh.id = ${SHIP} AND ${guard}`,
  ],
  ...over,
});

/** An `unknown` effect, as a timed-out dispatch leaves it. */
async function unknownEffect() {
  await seed();
  await runEffect(spec({ dispatch: vi.fn(async () => ({ kind: "ambiguous", reason: "timeout after send" })) }));
  expect((await row()).state).toBe("unknown");
  return String((await row()).id);
}
const confirm = (id: string, externalId: string) =>
  resolveEffect(operator, id, { verb: "confirmed", externalId, by: "santi", evidence: `seen ${externalId}` }, { write: true });

/** A promise this test releases: a provider read that stalls until told. */
function stall<T>() {
  let release!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const p = new Promise<T>((res, rej) => ((release = res), (fail = rej)));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  return { p, release, fail, reached, enter: () => entered() };
}

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
});

describe("a confirmed answer is applied before it is returned", () => {
  it("(a) the claimant loses to an operator's `resolved`: the answer is confirmed, applied, with the Amphora id", async () => {
    await seed();
    const effectId = String((await row()).id);
    // While the claimant waits on the provider: a re-entry marks it unknown
    // and an operator records it confirmed. The claimant's own write then loses.
    const s = spec({
      dispatch: vi.fn(async () => {
        await q(`UPDATE shipment_effects SET state = 'unknown', last_error = 'reentry', outcome_at = now() WHERE id = $1`, [effectId]);
        expect(await confirm(effectId, "RET 9")).toMatchObject({ ok: true, written: true });
        return { kind: "confirmed", externalId: "RET 9", evidence: { sent: true } };
      }),
    });

    expect(await runEffect(s)).toMatchObject({ status: "confirmed", externalId: "RET 9" });
    const r = await row();
    expect(r).toMatchObject({ state: "resolved", resolution: "confirmed" });
    expect(r.applied_at).not.toBeNull();
    expect(await amphoraId()).toBe("RET 9");
  });
});

describe("recovery", () => {
  it("(b) a stopped submission with an unapplied confirmation is a candidate once — not after the run applied it", async () => {
    await seed();
    // Stopped: a planned correos_label is unknown.
    await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq, state, last_error, claim_token,
               generation, request, dispatched_at, outcome_at)
             VALUES ('${SHIP}', 'correos_label', '', 1, 'unknown', 'timeout', gen_random_uuid(), 1, '{}'::jsonb, now(), now())`);
    // The amphora_create was confirmed by an operator and not applied yet.
    await q(`UPDATE shipment_effects SET state = 'unknown', claim_token = gen_random_uuid(), generation = 1,
               request = '{}'::jsonb, dispatched_at = now() - interval '1 hour', outcome_at = now()
             WHERE kind = 'amphora_create'`);
    expect(await confirm(String((await row()).id), "RET 5")).toMatchObject({ ok: true, written: true });

    expect((await lifecycleCandidates(10)).map((c) => c.submissionId)).toEqual([SUB]);

    // The run applies it (and stops on the label again).
    expect(await runEffect(spec())).toMatchObject({ status: "confirmed", externalId: "RET 5" });
    expect(await lifecycleCandidates(10)).toEqual([]);
  });
});

describe("an adoption is bound to ONE decision (R1-4)", () => {
  it("(c) a contradicted adoption becomes unknown with one alert, and nothing restarts it", async () => {
    const effectId = await unknownEffect();
    await confirm(effectId, "RET 1");
    const R = (await row()).resolution_id;
    expect(R).toMatch(/^[0-9a-f-]{36}$/);
    const adopt = vi.fn(async () => {
      throw new FatalError("Amphora has no return RET 1");
    });

    expect(await runEffect(spec({ adopt }))).toEqual({ status: "unknown", effectId });
    expect(await runEffect(spec({ adopt }))).toEqual({ status: "unknown", effectId });
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(await row()).toMatchObject({ state: "unknown", resolution_id: R, applied_at: null });
    expect((await alerts()).filter((k) => k.startsWith("adoption-refused"))).toEqual([`adoption-refused:${R}`]);
    expect(await amphoraId()).toBeNull();
    expect(await lifecycleCandidates(10)).toEqual([]);
    expect((await q(`SELECT state FROM return_submissions`))[0].state).toBe("processing");
  });

  it("(d) stale success: adopter 1's R1 write lands nothing; it reloads, adopts R2 and answers R2", async () => {
    const effectId = await unknownEffect();
    await confirm(effectId, "RET 1");
    const R1 = (await row()).resolution_id;

    // Adopter 1 reads R1, then its provider read stalls.
    const first = stall<{ externalId: string; evidence: unknown }>();
    const adopt1 = vi.fn(async (externalId: string) => {
      if (adopt1.mock.calls.length === 1) {
        first.enter();
        return first.p;
      }
      return { externalId, evidence: { read: externalId } };
    });
    const adopter1 = runEffect(spec({ adopt: adopt1 }));
    await first.reached;

    // Adopter 2 refuses R1; the operator records R2.
    const adopt2 = vi.fn(async () => {
      throw new FatalError("Amphora has no return RET 1");
    });
    expect(await runEffect(spec({ adopt: adopt2 }))).toEqual({ status: "unknown", effectId });
    expect(await confirm(effectId, "RET 2")).toMatchObject({ ok: true, written: true });
    const R2 = (await row()).resolution_id;
    expect(R2).not.toBe(R1);

    // Adopter 1's R1 read now returns (the old answer).
    first.release({ externalId: "RET 1", evidence: { read: "RET 1" } });
    expect(await adopter1).toMatchObject({ status: "confirmed", externalId: "RET 2" });
    expect(adopt1).toHaveBeenNthCalledWith(2, "RET 2", { order: "100" });
    expect(await amphoraId()).toBe("RET 2");
    expect(await row()).toMatchObject({ state: "resolved", resolution_id: R2 });
    expect((await row()).applied_at).not.toBeNull();
  });

  it("(e) stale refusal: adopter 1's R1 refusal leaves R2 resolved and queues no alert", async () => {
    const effectId = await unknownEffect();
    await confirm(effectId, "RET 1");
    const R1 = (await row()).resolution_id;

    const first = stall<never>();
    const adopt1 = vi.fn(async (externalId: string) => {
      if (adopt1.mock.calls.length === 1) {
        first.enter();
        return first.p;
      }
      return { externalId, evidence: { read: externalId } };
    });
    const adopter1 = runEffect(spec({ adopt: adopt1 }));
    await first.reached;

    const adopt2 = vi.fn(async () => {
      throw new FatalError("Amphora has no return RET 1");
    });
    await runEffect(spec({ adopt: adopt2 }));
    await confirm(effectId, "RET 2");
    const R2 = (await row()).resolution_id;
    const before = await alerts();

    // Adopter 1's stale read now contradicts R1 too.
    first.fail(new FatalError("Amphora has no return RET 1"));
    await adopter1;

    const r = await row();
    expect(r).toMatchObject({ state: "resolved", resolution: "confirmed", resolution_id: R2, external_id: "RET 2" });
    // No second refusal alert: the R1 refusal wrote nothing.
    expect((await alerts()).filter((k) => k.startsWith("adoption-refused"))).toEqual([`adoption-refused:${R1}`]);
    expect((await alerts()).filter((k) => !before.includes(k))).toEqual([]);
  });

  it("every operator decision gets its own resolution id; the previous one is kept in evidence", async () => {
    const effectId = await unknownEffect();
    await confirm(effectId, "RET 1");
    const R1 = (await row()).resolution_id;
    await runEffect(spec({ adopt: vi.fn(async () => Promise.reject(new FatalError("no such return"))) }));
    await resolveEffect(operator, effectId, { verb: "rejected", by: "santi", evidence: "none at Amphora" }, { write: true });
    const r = await row();
    expect(r.resolution_id).not.toBe(R1);
    expect(r.evidence.previous_resolution_id).toBe(R1);
  });
});
