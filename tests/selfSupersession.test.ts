import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { Budget } from "@/lib/budget";

// F4-3 T8 (§8, F4-3 R2-7, Q6) on the real SQL: Amphora holds a different
// carrier number than the parcel's verified SELF attempt. In the refresh's one
// statement: the old attempt is superseded by a new `amphora_override`
// attempt, its undispatched approval is superseded (never sent, never a stop),
// the parcel's tracking becomes Amphora's, ops is told both numbers — and the
// old number stays claimed.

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
const amphora = vi.hoisted(() => ({ records: new Map<string, any>() }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => ids.map((id) => amphora.records.get(id)).filter(Boolean),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const job = { job: "test" } as any;
const refresh = async (id: string) => (await import("@/lib/parcels/refresh")).refreshRegistration(job, id, Budget.of(60_000));
const record = (registrationId: string, over: Record<string, unknown>) =>
  amphora.records.set(`RET ${registrationId}`, { id: `RET ${registrationId}`, external_id: "x", items: [], ...over });

/** A SELF parcel whose customer attempt `number` was verified, with its approval effect in `approveState`. */
async function selfParcel(opts: { number?: string; approveState?: "undispatched" | "dispatched"; orderId?: string; po?: number } = {}) {
  const s = await seedSubmission(env.pg, { orderId: opts.orderId, lines: [line(opts.po ?? 1)], parcel: { received: "none", method: "SELF" } });
  const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [s.id]);
  const [a] = await q(
    `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, source, state, decided_by, decided_at)
     VALUES ($1, $2, 'NACEX', 'https://nacex/a', 'portal', 'verified', 'carrier:nacex', now()) RETURNING id`,
    [sh.id, opts.number ?? "7280/111"]
  );
  const dispatched = opts.approveState === "dispatched";
  const [e] = await q(
    `INSERT INTO shipment_effects (shipment_id, kind, command_key, state, claim_token, dispatched_at, request)
     VALUES ($1, 'amphora_approve', $2, $3, CASE WHEN $4 THEN gen_random_uuid() END, CASE WHEN $4 THEN now() END,
             CASE WHEN $4 THEN '{}'::jsonb END) RETURNING id`,
    [sh.id, String(a.id), dispatched ? "dispatched" : "undispatched", dispatched]
  );
  return { s, registrationId: s.registrationId!, shipmentId: String(sh.id), attemptId: String(a.id), approveId: String(e.id) };
}

const attempts = async (shipmentId: string) =>
  q(
    `SELECT id, locator, carrier, source, state, superseded_by, decided_by, number_released_at FROM tracking_attempts
      WHERE shipment_id = $1 ORDER BY submitted_at, source`,
    [shipmentId]
  );
const alerts = async (prefix: string) => q(`SELECT dedupe_key, body FROM ops_alerts WHERE dedupe_key LIKE $1 ORDER BY dedupe_key`, [`${prefix}%`]);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  amphora.records.clear();
});

describe("T8: Amphora's number supersedes the verified SELF attempt", () => {
  it("old attempt superseded by an amphora_override attempt, its unsent approval superseded, the parcel's tracking is Amphora's, ops told both", async () => {
    const p = await selfParcel();
    record(p.registrationId, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999", carrier_url: "https://ups/1Z999" });

    const out = (await refresh(p.registrationId)) as any;
    expect(out.kind).toBe("refreshed");
    const [old, next] = await attempts(p.shipmentId);
    expect(old).toMatchObject({ id: p.attemptId, state: "superseded", superseded_by: next.id, number_released_at: null });
    expect(next).toMatchObject({ locator: "1Z999", carrier: "UPS", source: "amphora_override", state: "verified", decided_by: "amphora" });
    expect(out.superseded).toEqual({ attemptId: p.attemptId, by: next.id, byState: "verified" });
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [p.approveId])).toEqual([{ state: "superseded" }]);
    expect(await q(`SELECT locator, carrier, carrier_url FROM parcel_registrations WHERE id = $1`, [p.registrationId])).toEqual([
      { locator: "1Z999", carrier: "UPS", carrier_url: "https://ups/1Z999" },
    ]);
    const [alert] = await alerts("self-tracking-superseded:");
    expect(alert.dedupe_key).toBe(`self-tracking-superseded:${p.attemptId}`);
    expect(alert.body).toContain("7280/111");
    expect(alert.body).toContain("1Z999");

    // The superseded approval is terminal and never a stop of the lifecycle.
    const { stopsLifecycle } = await import("@/lib/lifecycle/lanes");
    expect(stopsLifecycle({ kind: "amphora_approve", planned: false, state: "superseded" as any, resolution: null })).toBe(false);

    // Idempotent: the next refresh of the same read changes nothing more.
    await refresh(p.registrationId);
    expect(await attempts(p.shipmentId)).toHaveLength(2);
  });

  it("the same number spelled with spaces or another case is not an override", async () => {
    const p = await selfParcel({ number: "7280 111x" });
    record(p.registrationId, { internal_status: "APROVED", carrier: "NACEX", carrier_number: "7280111X" });
    const out = (await refresh(p.registrationId)) as any;
    expect(out.superseded).toBeNull();
    expect((await attempts(p.shipmentId)).map((a: any) => a.state)).toEqual(["verified"]);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [p.approveId])).toEqual([{ state: "undispatched" }]);
  });

  it("an approval already dispatched is left to the read-back: not superseded", async () => {
    const p = await selfParcel({ approveState: "dispatched" });
    record(p.registrationId, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999" });
    await refresh(p.registrationId);
    expect((await attempts(p.shipmentId)).map((a: any) => a.state)).toEqual(["superseded", "verified"]);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [p.approveId])).toEqual([{ state: "dispatched" }]);
  });

  it("Amphora's number already held by another return: the override waits for a human (submitted + tracking-in-use)", async () => {
    const other = await selfParcel({ number: "1Z999", orderId: "200", po: 2 });
    await q(`UPDATE tracking_attempts SET carrier = 'UPS' WHERE id = $1`, [other.attemptId]);
    const p = await selfParcel({ po: 1 });
    record(p.registrationId, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999" });

    const out = (await refresh(p.registrationId)) as any;
    const [old, next] = await attempts(p.shipmentId);
    expect(old.state).toBe("superseded");
    expect(next).toMatchObject({ locator: "1Z999", state: "submitted", decided_by: null, source: "amphora_override" });
    expect(out.superseded).toMatchObject({ byState: "submitted" });
    expect((await alerts("tracking-in-use:")).map((a: any) => a.dedupe_key)).toEqual([`tracking-in-use:${next.id}`]);
  });

  it("a read whose status is refused (stale rank) is never the basis of an override (D6)", async () => {
    const p = await selfParcel();
    await q(`UPDATE parcel_registrations SET status = 'RECEIVED' WHERE id = $1`, [p.registrationId]);
    record(p.registrationId, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999" });
    await refresh(p.registrationId);
    expect((await attempts(p.shipmentId)).map((a: any) => a.state)).toEqual(["verified"]);
  });

  it("a shared parcel (two live shipments) changes nothing and tells ops (F4-4a K6)", async () => {
    const p = await selfParcel();
    const b = await seedSubmission(env.pg, { lines: [line(3)], parcel: false });
    await q(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
             VALUES ($1, '100', $2, 'gid://shopify/Return/2', 'lifecycle')`, [p.registrationId, b.id]);
    await q(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, '100', 'SELF', $2)`, [b.id, p.registrationId]);
    record(p.registrationId, { internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999" });

    await refresh(p.registrationId);
    expect((await attempts(p.shipmentId)).map((a: any) => a.state)).toEqual(["verified"]);
    expect(await q(`SELECT state FROM shipment_effects WHERE id = $1`, [p.approveId])).toEqual([{ state: "undispatched" }]);
    expect((await alerts("self-tracking-override-shared:")).length).toBe(1);
  });
});
