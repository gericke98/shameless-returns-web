import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { processingSubmission } from "./support/lifecycleFixture";
import { bookedRequest } from "./support/collectionFixture";

// F4-3 T7b: a PARCEL's emails (registration-owned effects, rev 2 R8, rev 3 Q4)
// through the one effect engine, on the REAL migrations (PGlite): the
// executor, the Q4 suppression at claim time, supersession when the parcel
// leaves `live`, recovery's unplanned phase, resolve-effect, and Correos
// tracking-sync recording the same keys the Amphora refresh does.

process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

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
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const sent = vi.hoisted(() => ({ calls: [] as any[] }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => {
    sent.calls.push(m);
    return { kind: "accepted", messageId: `pm-${sent.calls.length}` };
  },
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => ({ runId: `run-${effectId}` }),
  lifecycleRunState: async () => ({ generation: 0, state: "running" }),
  startLifecycle: async () => ({ runId: "r", recorded: true }),
}));
vi.mock("@/lib/server/opsAlertOutbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/opsAlertOutbox")>()),
  enqueueOpsAlert: async () => true,
}));

import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { unplannedEffectsToRecover } from "@/lib/lifecycle/recovery";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { recordCorreosMilestone } from "@/lib/parcels/correosTracking";
import { longDate } from "@/lib/emails";
import { systemTarget } from "@/lib/server/identity";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "710";
const job = (o = ORDER) => systemTarget(o, "test");

/** A live CORREOS parcel (the real intent path) with its locator. */
async function parcel(method: "CORREOS" | "AMPHORA" = "CORREOS") {
  const { shipmentId } = await processingSubmission(q, ORDER, method);
  const [reg] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
  const registrationId = String(reg.registration_id);
  await q(`UPDATE parcel_registrations SET locator = 'PQ1', carrier = 'Correos', carrier_url = 'https://c/PQ1' WHERE id = $1`, [registrationId]);
  return { registrationId, shipmentId };
}
/** An effect of the parcel in `state`, with the columns that state requires (0017/0020 CHECKs). */
const insertEffect = async (registrationId: string, key: string, state = "undispatched", ago = "0 minutes") => {
  const sent = state === "confirmed" || state === "unknown";
  return String(
    (
      await q(
        `INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, state, created_at,
           claim_token, dispatched_at, request, outcome_at, external_id, evidence)
         VALUES ($1, $2, 'notify', $3, $4, now() - $5::interval,
           ${sent ? "gen_random_uuid(), now(), '{}'::jsonb" : "NULL, NULL, NULL"},
           ${state === "undispatched" ? "NULL" : "now()"},
           ${state === "confirmed" ? "'pm-old'" : "NULL"},
           ${state === "historical" || state === "confirmed" ? `'{"source":"test"}'::jsonb` : "NULL"})
         RETURNING id`,
        [registrationId, ORDER, key, state, ago]
      )
    )[0].id
  );
};
const cancel = (registrationId: string) =>
  q(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [registrationId]);
const stateOf = async (id: string) => (await q(`SELECT state, last_error, external_id FROM shipment_effects WHERE id = $1`, [id]))[0];

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  sent.calls.length = 0;
});

describe("a parcel's email through the executor", () => {
  it("sends a milestone once, to the order's customer, tagged by its parcel", async () => {
    const { registrationId } = await parcel();
    const id = await insertEffect(registrationId, "milestone:in_transit");
    expect(await dispatchEffect(job(), { effectId: id, orderId: ORDER })).toMatchObject({ status: "confirmed" });
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0].to).toBe(`${ORDER}@example.com`);
    expect(sent.calls[0].metadata).toEqual({ registration_id: registrationId, effect_id: id });
    expect((await stateOf(id)).state).toBe("confirmed");
    // A second run of the same effect never sends again.
    await dispatchEffect(job(), { effectId: id, orderId: ORDER });
    expect(sent.calls).toHaveLength(1);
  });

  it("refuses a parcel effect of another order", async () => {
    const { registrationId } = await parcel();
    const id = await insertEffect(registrationId, "milestone:in_transit");
    await expect(dispatchEffect(job("999"), { effectId: id, orderId: "999" })).rejects.toThrow(/not an effect of order 999/);
    expect(sent.calls).toHaveLength(0);
  });

  it("an Amphora collection whose request is confirmed (cm-plan N1) gets the booked copy: the confirmed date and the tracking number", async () => {
    const { registrationId } = await parcel("AMPHORA");
    const id = await insertEffect(registrationId, "milestone:collection");
    const { noticeId } = await bookedRequest(q, registrationId, { date: "2027-01-12" });
    expect(noticeId).toBe(id);
    expect(await dispatchEffect(job(), { effectId: id, orderId: ORDER })).toMatchObject({ status: "confirmed" });
    expect(sent.calls[0].htmlBody).toContain("PQ1");
    expect(sent.calls[0].htmlBody).toContain(longDate("es", "2027-01-12"));
    expect(sent.calls[0].subject).toBe("Tu recogida está confirmada");
  });
});

describe("cm-plan N1: a booking claim needs a confirmed collection request", () => {
  it("an Amphora collection notice no request owns has nothing to tell: a definitive no (alerted), nothing is sent", async () => {
    const { registrationId } = await parcel("AMPHORA");
    const id = await insertEffect(registrationId, "milestone:collection");
    expect((await dispatchEffect(job(), { effectId: id, orderId: ORDER })).status).toBe("rejected");
    expect(sent.calls).toHaveLength(0);
  });
});

describe("Q4 suppression at dispatch", () => {
  it("withholds a milestone when the parcel already got an equal or later one", async () => {
    const { registrationId } = await parcel();
    await insertEffect(registrationId, "milestone:received", "confirmed");
    const id = await insertEffect(registrationId, "milestone:in_transit");
    const result = await dispatchEffect(job(), { effectId: id, orderId: ORDER });
    expect(result.status).toBe("withheld");
    expect(sent.calls).toHaveLength(0);
    expect((await stateOf(id)).state).toBe("refused");
  });

  it("counts a historical (cutover) send as sent", async () => {
    const { registrationId } = await parcel();
    await insertEffect(registrationId, "milestone:in_transit", "historical");
    const id = await insertEffect(registrationId, "milestone:collection");
    expect((await dispatchEffect(job(), { effectId: id, orderId: ORDER })).status).toBe("withheld");
    expect(sent.calls).toHaveLength(0);
  });

  it("an earlier milestone never suppresses a later one, and an incident is never suppressed", async () => {
    const { registrationId } = await parcel();
    await insertEffect(registrationId, "milestone:collection", "confirmed");
    const later = await insertEffect(registrationId, "milestone:received");
    expect((await dispatchEffect(job(), { effectId: later, orderId: ORDER })).status).toBe("confirmed");
    const incident = await insertEffect(registrationId, "incident:3");
    expect((await dispatchEffect(job(), { effectId: incident, orderId: ORDER })).status).toBe("confirmed");
    expect(sent.calls).toHaveLength(2);
  });
});

describe("a parcel that leaves live", () => {
  it("supersedes its unsent emails in the same statement, and never sends them", async () => {
    const { registrationId } = await parcel();
    const unsent = await insertEffect(registrationId, "milestone:in_transit");
    const sentOne = await insertEffect(registrationId, "milestone:collection", "confirmed");
    await cancel(registrationId);
    expect((await stateOf(unsent)).state).toBe("superseded");
    expect((await stateOf(sentOne)).state).toBe("confirmed");
    expect(await dispatchEffect(job(), { effectId: unsent, orderId: ORDER })).toEqual({ status: "superseded" });
    expect(sent.calls).toHaveLength(0);
  });
});

describe("recovery and the operator", () => {
  it("recovery runs a live parcel's email past its grace, and not a superseded one", async () => {
    const { registrationId } = await parcel();
    const id = await insertEffect(registrationId, "milestone:in_transit", "undispatched", "5 minutes");
    const fresh = await insertEffect(registrationId, "milestone:received", "undispatched", "0 minutes");
    expect(await unplannedEffectsToRecover(10)).toEqual([
      { effectId: id, orderId: ORDER, submissionId: `parcel:${registrationId}`, kind: "notify", commandKey: "milestone:in_transit" },
    ]);
    void fresh;
    await cancel(registrationId);
    expect(await unplannedEffectsToRecover(10)).toEqual([]);
  });

  it("resolve-effect decides an unknown parcel email, with no submission consequence", async () => {
    const { registrationId } = await parcel();
    const id = await insertEffect(registrationId, "milestone:in_transit", "unknown");
    const out = await resolveEffect(systemTarget("resolve-effect"), id, { verb: "rejected", by: "ops", evidence: "bounced" }, { write: true });
    expect(out.ok).toBe(true);
    expect((await stateOf(id)).state).toBe("resolved");
    const [sub] = await q(`SELECT state FROM return_submissions WHERE order_id = $1`, [ORDER]);
    expect(sub.state).toBe("processing");
  });
});

describe("Correos tracking-sync records the parcel's keys", () => {
  it("records a milestone once; the Amphora refresh's insert of the same key is the same effect", async () => {
    const { registrationId } = await parcel();
    const p = { registrationId, orderId: ORDER, locator: "PQ1", carrier: "Correos" };
    const first = await recordCorreosMilestone(job(), p, "in_transit");
    expect(first.kind).toBe("inserted");
    expect((await recordCorreosMilestone(job(), p, "in_transit")).kind).toBe("exists");
    const rows = await q(`SELECT id FROM shipment_effects WHERE registration_id = $1 AND command_key = 'milestone:in_transit'`, [registrationId]);
    expect(rows).toHaveLength(1);
  });

  it("K3/N1: Correos 'accepted' on a CORREOS parcel plans its collection milestone; on an AMPHORA parcel never — its request's notice is the one", async () => {
    const correos = await parcel();
    expect((await recordCorreosMilestone(job(), { registrationId: correos.registrationId, orderId: ORDER, locator: "PQ1", carrier: "Correos" }, "accepted")).kind).toBe(
      "inserted"
    );
    await env.reset();
    const amphora = await parcel("AMPHORA");
    const p = { registrationId: amphora.registrationId, orderId: ORDER, locator: "PQ1", carrier: "Correos" };
    expect((await recordCorreosMilestone(job(), p, "accepted")).kind).toBe("booking-not-recorded");
    expect(await q(`SELECT id FROM shipment_effects WHERE registration_id = $1`, [amphora.registrationId])).toHaveLength(0);
    // A later milestone of the same parcel is not a booking claim.
    expect((await recordCorreosMilestone(job(), p, "in_transit")).kind).toBe("inserted");
    await bookedRequest(q, amphora.registrationId);
    expect((await recordCorreosMilestone(job(), p, "accepted")).kind).toBe("exists");
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id = $1 AND command_key = 'milestone:collection'`, [amphora.registrationId])).toEqual([{ n: 1 }]);
  });

  it("records a problem as the parcel's incident at its fact version", async () => {
    const { registrationId } = await parcel();
    await q(`UPDATE parcel_registrations SET fact_version = 4 WHERE id = $1`, [registrationId]);
    const r = await recordCorreosMilestone(job(), { registrationId, orderId: ORDER, locator: "PQ1", carrier: null }, "problem");
    expect(r).toMatchObject({ kind: "inserted", commandKey: "incident:4" });
  });

  it("records nothing for a parcel that is no longer live or no longer carries that locator", async () => {
    const { registrationId } = await parcel();
    const p = { registrationId, orderId: ORDER, locator: "OTHER", carrier: "Correos" };
    expect((await recordCorreosMilestone(job(), p, "received")).kind).toBe("not-live");
    await cancel(registrationId);
    expect((await recordCorreosMilestone(job(), { ...p, locator: "PQ1" }, "received")).kind).toBe("not-live");
    expect(await q(`SELECT id FROM shipment_effects WHERE registration_id = $1`, [registrationId])).toHaveLength(0);
  });
});
