import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vsub } from "./support/verified";
import { Budget } from "@/lib/budget";

// F4-2 §4 / R3 / R4: what the order page and the customer's cancel read — one
// entry per live submission, from its registration and attempts. Real SQL.

vi.mock("server-only", () => ({}));
const world = vi.hoisted(() => ({ amphora: [] as any[] }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => world.amphora.filter((r) => ids.includes(r.id)),
}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const lib = () => import("@/lib/server/liveReturns");

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("liveReturnsOf / liveReturnOf", () => {
  it("one entry per submission that owns its lines, with its registration's status, locator and carrier", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    const b = await seedSubmission(env.pg, { lines: [line(2)] });
    const c = await seedSubmission(env.pg, { lines: [line(3)], parcel: { received: "none" } });
    await q(`UPDATE return_submissions SET state = 'cancelled' WHERE id = $1`, [c.id]);
    await q(`UPDATE parcel_registrations SET locator = 'PQ1ES', carrier = 'CORREOS', carrier_url = 'https://c' WHERE id = $1`, [a.registrationId]);
    await q(`UPDATE orders SET locator = 'ORDER-LOCATOR', return_status = 'FINISHED' WHERE id = '100'`);

    const live = await (await lib()).liveReturnsOf("100");
    expect(live.map((r) => r.submissionId).sort()).toEqual([a.id, b.id].sort());
    expect(live.find((r) => r.submissionId === a.id)).toMatchObject({
      state: "accepted", method: "CORREOS", registrationStatus: "PENDING", locator: "PQ1ES", carrier: "CORREOS", attemptDispatched: false, settling: false,
    });
    expect(live.find((r) => r.submissionId === b.id)).toMatchObject({ registrationStatus: "RECEIVED", locator: null });
  });

  it("R4: a submitted attempt of its shipment marks it dispatched; a rejected one does not", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "SELF" } });
    const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [a.id]);
    await q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
             VALUES ($1, 'X1', 'UPS', 'https://u', 'rejected', 'ops', now())`, [sh.id]);
    expect(await (await lib()).liveReturnOf(vsub("100", a.id))).toMatchObject({ attemptDispatched: false });
    await q(`INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url) VALUES ($1, 'X2', 'UPS', 'https://u')`, [sh.id]);
    expect(await (await lib()).liveReturnOf(vsub("100", a.id))).toMatchObject({ attemptDispatched: true });
  });

  it("liveReturnOf is bound to the order: another order's id reads nothing", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    expect(await (await lib()).liveReturnOf(vsub("999", a.id))).toBeNull();
  });
});

// Codex whole-branch review (35f2719) finding 3 / fix F3: the refresh stores
// EXCEPTION* apart from the ranked status (F4-3 §7); cancellation's "moved"
// predicate must read it — in the read model, the pure eligibility, and the
// locked claim.
describe("F3 — an incident stored apart from the status blocks cancel", () => {
  it("Codex repro: an accepted SELF return, no attempt, refreshed with Amphora EXCEPTION → not cancellable, claim refuses in-transit", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "SELF" } });
    const reg = a.registrationId!;
    world.amphora = [{ id: `RET ${reg}`, order_id: "SHP 100", external_id: "100", internal_status: "EXCEPTION", items: [] }];
    const { refreshRegistration } = await import("@/lib/parcels/refresh");
    expect((await refreshRegistration(sys, reg, Budget.of(10_000))).kind).toBe("refreshed");
    expect((await q(`SELECT status, status_exception FROM parcel_registrations WHERE id = $1`, [reg]))[0]).toEqual({
      status: "PENDING",
      status_exception: "EXCEPTION",
    });

    const live = await (await lib()).liveReturnOf(vsub("100", a.id));
    expect(live).toMatchObject({ registrationStatus: "PENDING", registrationException: "EXCEPTION", attemptDispatched: false });
    const { cancelEligibility } = await import("@/lib/cancelEligibility");
    expect(cancelEligibility(live, "not-moved")).toEqual({ cancellable: false, reason: "in-transit" });

    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub("100", a.id))).toBe("in-transit");
    expect((await q(`SELECT holder FROM return_submissions WHERE id = $1`, [a.id]))[0].holder).toBeNull();
  });

  it("the same parcel with no incident is cancellable and the claim takes it (control)", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "SELF" } });
    const live = await (await lib()).liveReturnOf(vsub("100", a.id));
    const { cancelEligibility } = await import("@/lib/cancelEligibility");
    expect(cancelEligibility(live, "not-moved")).toEqual({ cancellable: true });
    const { claimForCancellation } = await import("@/lib/server/submissionScope");
    expect(await claimForCancellation(vsub("100", a.id))).toBe("claimed");
  });
});
