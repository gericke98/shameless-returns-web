import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { Budget } from "@/lib/budget";

// Plan 2026-12-16-f4-merge-main M1 / g62 item 7, on the real SQL and the REAL
// reader (only the HTTP layer is mocked): the refresh's by-id read goes
// through the one paged reader, so a read that is not complete is
// `unreadable` — nothing written, no `absent` (which raises a
// no_registration_record investigation and a per-parcel alert). Only a
// COMPLETE read that does not list the id is `absent`.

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
const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => {
  const actual = (await importOriginal<any>()).default;
  return { default: { ...actual, request: http.request } };
});

const BASE = "https://api.amphora.test/prod-integrations-api";
const RETURNS = `${BASE}/Shameless/returns`;
const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const job = { job: "test" } as any;
const refresh = async (id: string, budget = Budget.of(60_000)) =>
  (await import("@/lib/parcels/refresh")).refreshRegistration(job, id, budget);
const reg = async (id: string) =>
  (await q(`SELECT status, fact_version, refreshed_at IS NOT NULL AS refreshed FROM parcel_registrations WHERE id = $1`, [id]))[0];

/** A complete synthetic record (every field the read schema requires). */
const record = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  order_id: "SHP 100",
  external_id: "x",
  internal_status: "APROVED",
  name: "#100",
  time: "2026-12-01T09:00:00",
  time_approved: null,
  time_received: null,
  time_processed: null,
  time_carrier_delivered: null,
  carrier: "UPS",
  carrier_number: "1Z9",
  carrier_url: "https://ups/1Z9",
  items: [{ sku: "SKU-1", product_id: null, quantity: "1", quantity_received: "0" }],
  ...over,
});

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  http.request.mockReset();
  vi.stubEnv("AMPHORA_API_KEY", "amphora-key");
  vi.stubEnv("AMPHORA_TENANT_ID", "Shameless");
  vi.stubEnv("AMPHORA_COMPANY_API_URL", BASE);
});
afterEach(() => vi.unstubAllEnvs());

describe("refresh through the one reader", () => {
  it("a missing next_url on page 1 of the by-id read is `unreadable` (typed shape failure), not `absent`; nothing is written", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    // Page 1 carries no record and no link: the old pager read this as "the end".
    http.request.mockResolvedValueOnce({ data: { return_orders: [] } });
    const out = await refresh(s.registrationId!);
    expect(out).toMatchObject({
      kind: "unreadable",
      registrationId: s.registrationId,
      failure: { kind: "shape", resource: "returns", caller: "parcel-refresh", page: 1, paths: ["next_url"] },
    });
    expect(await reg(s.registrationId!)).toMatchObject({ fact_version: 0, refreshed: false });
    expect(http.request.mock.calls[0][0]).toMatchObject({ url: RETURNS, params: { ids: `RET ${s.registrationId}` } });
  });

  it("the record on page 2 of a complete read is found and written", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    const id = `RET ${s.registrationId}`;
    http.request
      .mockResolvedValueOnce({ data: { return_orders: [], next_url: `${RETURNS}?cursor=2` } })
      .mockResolvedValueOnce({ data: { return_orders: [record(id)], next_url: null } });
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "refreshed" });
    expect(await reg(s.registrationId!)).toMatchObject({ status: "APROVED", fact_version: 1, refreshed: true });
  });

  it("only a COMPLETE read without the id is `absent`", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    http.request.mockResolvedValueOnce({ data: { return_orders: [], next_url: null } });
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "absent", amphoraReturnId: `RET ${s.registrationId}` });
    expect(await reg(s.registrationId!)).toMatchObject({ fact_version: 0 });
  });

  it("budget exhaustion and a provider failure are both `unreadable`, each with its own typed failure", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    // The caller's budget is spent: no request at all.
    expect(await refresh(s.registrationId!, Budget.of(500))).toMatchObject({
      kind: "unreadable",
      failure: { kind: "budget-exhausted", caller: "parcel-refresh" },
    });
    expect(http.request).not.toHaveBeenCalled();
    // Time left, the provider failed: http.
    http.request.mockRejectedValueOnce(Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } }));
    expect(await refresh(s.registrationId!)).toMatchObject({ kind: "unreadable", failure: { kind: "http", status: 503 } });
    expect(await reg(s.registrationId!)).toMatchObject({ fact_version: 0, refreshed: false });
  });
});
