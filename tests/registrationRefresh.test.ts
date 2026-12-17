import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { bookedRequest } from "./support/collectionFixture";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { Budget } from "@/lib/budget";

// F4-3 §7 / R1 / R8 / Q4 on the real SQL: the one writer of a registration's
// Amphora facts — CAS on fact_version, milestones in the same statement,
// orders.* never written.

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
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
const amphora = vi.hoisted(() => ({ records: new Map<string, any>(), fail: null as Error | null, beforeAnswer: async () => {} }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    if (amphora.fail) throw amphora.fail;
    await amphora.beforeAnswer();
    return ids.map((id) => amphora.records.get(id)).filter(Boolean);
  },
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const job = { job: "test" } as any;
const refresh = async (id: string) => (await import("@/lib/parcels/refresh")).refreshRegistration(job, id, Budget.of(60_000));
const record = (registrationId: string, over: Record<string, unknown>) =>
  amphora.records.set(`RET ${registrationId}`, { id: `RET ${registrationId}`, external_id: "x", items: [], ...over });
const reg = async (id: string) =>
  (await q(`SELECT status, status_exception, locator, carrier, carrier_url, fact_version, received_items, refreshed_at IS NOT NULL AS refreshed
              FROM parcel_registrations WHERE id = $1`, [id]))[0];
const effects = async (id: string) =>
  (await q(`SELECT command_key, state, kind, shipment_id FROM shipment_effects WHERE registration_id = $1 ORDER BY command_key`, [id]));

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  amphora.records.clear();
  amphora.fail = null;
  amphora.beforeAnswer = async () => {};
});

describe("refreshRegistration", () => {
  it("writes the read's facts at v+1; a carrier number alone plans NO collection email (K3); orders.* is untouched", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    const before = (await q(`SELECT * FROM orders WHERE id = '100'`))[0];
    record(s.registrationId!, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z9", carrier_url: "https://ups/1Z9" });

    const out = await refresh(s.registrationId!);
    // K3: the booking is not recorded for this AMPHORA parcel: Amphora
    // assigning a carrier is not a booked collection (cm-plan N1 builds the
    // normal lane's confirmation).
    expect(out).toMatchObject({ kind: "refreshed", effects: [] });
    expect(await reg(s.registrationId!)).toMatchObject({ status: "APROVED", locator: "1Z9", carrier: "UPS", carrier_url: "https://ups/1Z9", fact_version: 1, refreshed: true });
    expect(await effects(s.registrationId!)).toEqual([]);
    expect((await q(`SELECT * FROM orders WHERE id = '100'`))[0]).toEqual(before);

    // The same read again: a new version, nothing new to say.
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "refreshed", effects: [] });
    expect(await reg(s.registrationId!)).toMatchObject({ fact_version: 2 });
  });

  it("cm-plan N1: with the parcel's request confirmed, the first carrier number plans nothing new — the request's notice is the parcel's one milestone:collection", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    const { noticeId } = await bookedRequest(q, s.registrationId!);
    record(s.registrationId!, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z9", carrier_url: "https://ups/1Z9" });
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "refreshed", effects: [] });
    expect(await q(`SELECT id, command_key FROM shipment_effects WHERE registration_id = $1`, [s.registrationId])).toEqual([
      { id: noticeId, command_key: "milestone:collection" },
    ]);
  });

  it("one email per milestone per parcel: TRAVELLING → EXCEPTION → TRAVELLING → RECEIVED", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    await q(`UPDATE parcel_registrations SET locator = '1Z', carrier = 'UPS', status = 'APROVED' WHERE id = $1`, [s.registrationId]);
    for (const status of ["TRAVELLING", "EXCEPTION_HOLD", "TRAVELLING", "EXCEPTION_HOLD", "RECEIVED"]) {
      record(s.registrationId!, { internal_status: status });
      expect(await refresh(s.registrationId!)).toMatchObject({ kind: "refreshed" });
    }
    // The journey milestone after an incident is still sent (Q4): incidents and journey never suppress each other.
    expect((await effects(s.registrationId!)).map((e) => e.command_key)).toEqual([
      "incident:2",
      "incident:4",
      "milestone:in_transit",
      "milestone:received",
    ]);
    expect(await reg(s.registrationId!)).toMatchObject({ status: "RECEIVED", status_exception: null, fact_version: 5 });
  });

  it("an incident alerts ops in the same statement; a terminal conflict opens an investigation", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    record(s.registrationId!, { internal_status: "EXCEPTION" });
    await refresh(s.registrationId!);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([{ dedupe_key: `registration-incident:${s.registrationId}:1` }]);

    await q(`UPDATE parcel_registrations SET status = 'FINISHED', status_exception = NULL WHERE id = $1`, [s.registrationId]);
    record(s.registrationId!, { internal_status: "FINISHED_REJECTED" });
    await refresh(s.registrationId!);
    expect(await reg(s.registrationId!)).toMatchObject({ status: "FINISHED" });
    expect(await q(`SELECT cause, registration_id FROM parcel_investigations`)).toEqual([
      { cause: "terminal_conflict", registration_id: s.registrationId },
    ]);
  });

  it("the received count is stored from the same read; a lower rank is not written", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    record(s.registrationId!, {
      internal_status: "RECEIVED",
      time_processed: "2026-11-20 10:00:00",
      items: [{ sku: "SKU-1", quantity_received: "1" }],
    });
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "refreshed", observation: { kind: "counted" } });
    expect(await reg(s.registrationId!)).toMatchObject({ status: "RECEIVED", received_items: { "SKU-1": 1 } });
    record(s.registrationId!, { internal_status: "TRAVELLING" });
    await refresh(s.registrationId!);
    expect(await reg(s.registrationId!)).toMatchObject({ status: "RECEIVED" });
  });

  it("a write that lost the version is stale-observation: nothing written, no milestone", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    await q(`UPDATE parcel_registrations SET locator = '1Z', carrier = 'UPS', status = 'APROVED' WHERE id = $1`, [s.registrationId]);
    record(s.registrationId!, { internal_status: "TRAVELLING" });
    // Another refresh commits between our read of v and our write.
    amphora.beforeAnswer = async () => {
      amphora.beforeAnswer = async () => {};
      await q(`UPDATE parcel_registrations SET fact_version = fact_version + 1, status = 'RECEIVED' WHERE id = $1`, [s.registrationId]);
    };
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "stale-observation" });
    expect(await reg(s.registrationId!)).toMatchObject({ status: "RECEIVED", fact_version: 1 });
    expect(await effects(s.registrationId!)).toEqual([]);
  });

  it("absent, unreadable and not-refreshable are answers, never writes", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "absent" });
    amphora.fail = new Error("503");
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "unreadable" });
    await q(`UPDATE parcel_registrations SET amphora_return_id = NULL WHERE id = $1`, [s.registrationId]);
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "not-refreshable" });
    expect(await reg(s.registrationId!)).toMatchObject({ fact_version: 0, refreshed: false });
  });

  it("registrationsToRefresh: live with a stored id, never-refreshed first, then oldest", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    const b = await seedSubmission(env.pg, { lines: [line(2)], parcel: { received: "none" } });
    const c = await seedSubmission(env.pg, { lines: [line(3)], parcel: { received: "none" } });
    await q(`UPDATE parcel_registrations SET refreshed_at = now() - interval '1 hour' WHERE id = $1`, [a.registrationId]);
    await q(`UPDATE parcel_registrations SET refreshed_at = now() - interval '2 hours' WHERE id = $1`, [b.registrationId]);
    await q(`UPDATE parcel_registrations SET amphora_return_id = NULL WHERE id = $1`, [c.registrationId]);
    const { registrationsToRefresh } = await import("@/lib/parcels/refresh");
    expect(await registrationsToRefresh(10)).toEqual([b.registrationId, a.registrationId]);
  });
});

describe("R1-A4 (D6-A): a parcel with an undecided identity conflict", () => {
  const contest = async (registrationId: string) =>
    String(
      (
        await q(
          `INSERT INTO provider_identity_conflicts (registration_id, resource, correlation_key, kind, bound_id, observed_ids, source)
           VALUES ($1, 'returns', 'sub-key', 'ambiguous', $2, $3, 'amphora-create') RETURNING id`,
          [registrationId, `RET ${registrationId}`, [`RET ${registrationId}`, "RET OTHER"]]
        )
      )[0].id
    );

  it("refresh writes no fact, status, count or milestone (typed `contested`); its coverage is identity_contested; decided → refreshed", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    const id = s.registrationId!;
    const conflictId = await contest(id);
    const before = await reg(id);
    record(id, { internal_status: "FINISHED", carrier: "UPS", carrier_number: "1Z9", items: [] });
    expect(await refresh(id)).toEqual({ kind: "contested", registrationId: id, orderId: s.orderId });
    expect(await reg(id)).toEqual(before);
    expect(await effects(id)).toEqual([]);
    const { receiptCoverage } = await import("@/lib/parcels/receipt");
    expect((await receiptCoverage([1]))[0]).toMatchObject({ outcome: "identity_contested", registrationId: id });
    // Decided: the same read is written.
    await q(`UPDATE provider_identity_conflicts SET resolution = 'binding-stands', resolved_by = 'santi', resolution_evidence = 'ours', resolved_at = now() WHERE id = $1`, [conflictId]);
    expect(await refresh(id)).toMatchObject({ kind: "refreshed" });
    expect(await reg(id)).toMatchObject({ status: "FINISHED", fact_version: before.fact_version + 1 });
  });
});
