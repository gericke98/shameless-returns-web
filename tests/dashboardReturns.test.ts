import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4-2 §4: the dashboard reads submissions ⨝ lines ⨝ shipment ⨝ registration —
// one entry per submission, its status and tracking from its registration,
// never orders.locator / carrier / return_status. Real SQL.

vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const lib = () => import("@/lib/server/dashboardReturns");

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("dashboardReturns", () => {
  it("one entry per submission of an order, each with its own registration and only its own lines", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    const b = await seedSubmission(env.pg, { lines: [line(2), line(3)] });
    await q(`UPDATE parcel_registrations SET locator = 'PQ1ES', carrier = 'CORREOS' WHERE id = $1`, [a.registrationId]);
    await q(`UPDATE orders SET locator = 'ORDER-LOCATOR', carrier = 'UPS', return_status = 'FINISHED' WHERE id = '100'`);

    const rows = await (await lib()).dashboardReturns();
    expect(rows.map((r) => r.submissionId).sort()).toEqual([a.id, b.id].sort());
    const ra = rows.find((r) => r.submissionId === a.id)!;
    const rb = rows.find((r) => r.submissionId === b.id)!;
    expect(ra.order.id).toBe("100");
    expect(ra.registration).toMatchObject({ id: a.registrationId, status: "PENDING", locator: "PQ1ES", carrier: "CORREOS" });
    expect(rb.registration).toMatchObject({ id: b.registrationId, status: "RECEIVED", locator: null });
    expect(ra.lines.map((l) => l.id)).toEqual([1]);
    expect(rb.lines.map((l) => l.id)).toEqual([2, 3]);
  });

  it("F3b: the incident stored apart from the status is read beside it", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    await q(`UPDATE parcel_registrations SET status_exception = 'EXCEPTION' WHERE id = $1`, [a.registrationId]);
    const [row] = await (await lib()).dashboardReturns();
    expect(row.registration).toMatchObject({ status: "PENDING", statusException: "EXCEPTION" });
  });

  it("superseded and abandoned proposals are not listed", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    await q(`UPDATE return_submissions SET state = 'superseded' WHERE id = $1`, [a.id]);
    expect(await (await lib()).dashboardReturns()).toEqual([]);
  });

  it("registrationTracking reads the locator on the server; an unknown or malformed id reads nothing", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    await q(`UPDATE parcel_registrations SET locator = 'PQ1ES', carrier = 'CORREOS' WHERE id = $1`, [a.registrationId]);
    const { registrationTracking } = await lib();
    expect(await registrationTracking(a.registrationId!)).toEqual({ locator: "PQ1ES", carrier: "CORREOS" });
    expect(await registrationTracking(crypto.randomUUID())).toBeNull();
    expect(await registrationTracking("PQ1ES")).toBeNull();
  });

  it("latestRegistrationLabel: the newest label of THAT registration of THAT order", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    const b = await seedSubmission(env.pg, { lines: [line(2)], parcel: { received: "none" } });
    const label = (reg: string | null, n: string, at: string, order = "100") =>
      q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, registration_id, created_at) VALUES ($1, $2, 'pdf', $3, $4)`, [order, n, reg, at]);
    await label(a.registrationId, "A-OLD", "2026-11-01");
    await label(a.registrationId, "A-NEW", "2026-11-02");
    await label(b.registrationId, "B-NEWEST", "2026-11-03");
    const { latestRegistrationLabel } = await import("@/db/queries");
    expect((await latestRegistrationLabel("100", a.registrationId!))?.trackingNumber).toBe("A-NEW");
    expect(await latestRegistrationLabel("999", a.registrationId!)).toBeNull();
  });
});
