import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { pg16Available, startPg16 } from "./support/pg16";
import { sys } from "./support/verified";
import type { EvidenceItem } from "@/lib/parcels/cutover";

// Codex r2 B7: one order's capture is published once (lib/parcels/cutover.ts
// captureOrder). An existing publication is either this very capture — then
// nothing is written — or the new one is refused whole, never merged into it.
// PGlite for the rule; PostgreSQL 16 for two passes at once.

const http = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("axios", async (importOriginal) => ({ default: { ...(await importOriginal<any>()).default, request: http.request } }));

let active: any = settlementDatabase();
const lite = active;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any[]) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);

const ORDER = "100";
const gid = (n: number) => `gid://shopify/Return/${n}`;
/** What one pass read for the order: its returns (by number, OPEN unless said) and the marker over them. */
const capture = (...returns: Array<number | [number, string]>): EvidenceItem[] => {
  const read = returns.map((r) => (typeof r === "number" ? ([r, "OPEN"] as const) : r));
  return [
    ...read.map(([n, status]): EvidenceItem => ({ orderId: ORDER, kind: "shopify_return", id: gid(n), payload: { status, lines: [{ sku: `S${n}`, quantity: 1 }] } })),
    { orderId: ORDER, kind: "order_returns", id: ORDER, payload: { returns: read.map(([n]) => gid(n)).sort() } },
  ];
};
const SHAPES: Array<[string, EvidenceItem[], EvidenceItem[], boolean]> = [
  ["identical", capture(1, 2), capture(1, 2), true],
  ["a changed payload", capture(1), capture([1, "CLOSED"]), false],
  ["a strict subset then its superset", capture(1), capture(1, 2), false],
  ["a strict superset then its subset", capture(1, 2), capture(1), false],
  ["disjoint sets", capture(1), capture(2), false],
  ["nothing then something", capture(), capture(1), false],
];
type Query = (text: string, params?: any[]) => Promise<any[]>;
const seed = (q: Query) =>
  q(`INSERT INTO orders (id, order_number, locator, last_tracking_key, last_tracking_locator, tracking_nudge_stage)
     VALUES ('${ORDER}', '#100', 'PQ1', 'IN_TRANSIT', 'PQ1', 1)`);
const expectPublished = async (q: Query, items: EvidenceItem[]) => {
  const sorted = (rows: Array<{ kind: string; id: string; payload: unknown }>) => [...rows].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  expect(sorted((await q(`SELECT subject_kind AS kind, subject_id AS id, payload FROM cutover_evidence WHERE order_id = '${ORDER}'`)) as any)).toEqual(
    sorted(items.map(({ kind, id, payload }) => ({ kind, id, payload })))
  );
  const snapshots = await q(`SELECT order_columns ->> 'locator' AS locator, labels FROM order_return_snapshots WHERE order_id = '${ORDER}'`);
  expect(snapshots).toEqual([{ locator: "PQ1", labels: [] }]);
  expect(await q(`SELECT key, locator, nudge_stage, registration_id FROM notification_history WHERE order_id = '${ORDER}'`)).toEqual([
    { key: "IN_TRANSIT", locator: "PQ1", nudge_stage: 1, registration_id: null },
  ]);
};
const captureOrder = async (items: EvidenceItem[]) => (await import("@/lib/parcels/cutover")).captureOrder(sys as any, ORDER, items);
const refusalOf = async (error: unknown) => (await import("@/lib/parcels/cutover")).captureConflictOf(ORDER, error);
const REFUSED = { orderId: ORDER, reason: "capture-conflict", detail: `capture-published:${ORDER}` };

describe("a published capture is never extended", () => {
  const q: Query = async (text, params = []) => (await lite.pg.query(text, params)).rows;
  beforeAll(() => lite.ready);
  beforeEach(async () => {
    active = lite;
    await lite.reset();
    await seed(q);
  });

  it.each(SHAPES)("%s", async (_l, first, second, identical) => {
    expect(await captureOrder(first)).toBe(first.length);
    if (identical) expect(await captureOrder(second)).toBe(0);
    else expect(await refusalOf(await captureOrder(second).catch((e) => e))).toEqual(REFUSED);
    await expectPublished(q, first);
  });

  it("the same subjects under another marker are another capture", async () => {
    await captureOrder(capture(1));
    const other = capture(1).map((i) => (i.kind === "order_returns" ? { ...i, payload: { returns: [gid(9)] } } : i));
    expect(await refusalOf(await captureOrder(other).catch((e) => e))).toEqual(REFUSED);
    await expectPublished(q, capture(1));
  });
});

// Rev 6.1 change 10: the REAL listing reader and census provider over a mocked
// HTTP transport; the failure is typed by its kind and status, never its text.
describe("a throttled Amphora listing (HTTP 429)", () => {
  const q: Query = async (text, params = []) => (await lite.pg.query(text, params)).rows;
  beforeEach(async () => {
    active = lite;
    await lite.ready;
    await lite.reset();
    await seed(q);
    http.request.mockReset();
    vi.stubEnv("AMPHORA_API_KEY", "k");
    vi.stubEnv("AMPHORA_TENANT_ID", "T");
    vi.stubEnv("AMPHORA_COMPANY_API_URL", "https://api.amphora.test/api");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([["by name", 0], ["by id", 1]] as const)("%s: the read is not retried and nothing is stored", async (_l, answered) => {
    const { AxiosError } = (await import("axios")).default as unknown as typeof import("axios");
    const page = { data: { return_orders: [listed], next_url: null } };
    for (let i = 0; i < answered; i++) http.request.mockResolvedValueOnce(page);
    http.request.mockRejectedValue(new AxiosError("throttled", "ERR_BAD_REQUEST", undefined, undefined, { status: 429, data: {} } as any));
    const { cutoverProviders } = await import("@/lib/parcels/providers");
    const { runRegistrationImport } = await import("@/lib/parcels/cutover");
    const { AmphoraListingUnreadable } = await import("@/lib/server/amphoraListing");
    const providers = { ...cutoverProviders, orderReturns: async () => ({ ok: true as const, returns: [] }) };
    const error = await runRegistrationImport(sys as any, providers, { write: true }).catch((e) => e);
    expect(error).toBeInstanceOf(AmphoraListingUnreadable);
    expect(error.failure).toMatchObject({ kind: "http", status: 429 });
    expect(http.request).toHaveBeenCalledTimes(answered + 1);
    for (const table of ["cutover_evidence", "order_return_snapshots", "notification_history"]) {
      expect(await q(`SELECT count(*)::int AS n FROM ${table}`)).toEqual([{ n: 0 }]);
    }
  });
});
/** A complete listed record (the fields tests/amphoraListing.test.ts validates). */
const listed = {
  id: "RET 1", order_id: `SHP ${ORDER}`, external_id: null, internal_status: "PENDING", name: "#100", time: "2026-11-01T10:00:00+00:00",
  time_approved: null, time_travelling: null, time_carrier_delivered: null, time_received: null, time_processed: null, time_finished: null,
  time_cancelled: null, warehouse_id: "10", shop_name: "shop.test", exchange_order_id: null, price_reimbursed: null, currency: null,
  ecommerce_tags: [], customer_email: "c@example.test", customer_phone: "000", shipping_address: "Street 1", shipping_address2: null,
  shipping_address_city: "City", shipping_address_country_code: "FR", shipping_address_name: "Name", shipping_address_zip: "00000",
  carrier: null, carrier_number: null, carrier_url: null, carrier_instructions: { identificator: "x", category: "y" }, return_remark: null,
  images: [], items: [], exchange_items: [],
};

describe.skipIf(!pg16Available)("two passes capturing one order at once (PostgreSQL 16)", () => {
  let env: Awaited<ReturnType<typeof startPg16>>;
  const q: Query = async (text, params = []) => (await env.pool.query(text, params)).rows;
  beforeAll(async () => {
    env = await startPg16();
    active = env;
    await import("@/lib/parcels/cutover"); // loaded first, so each capture reaches the lock at once
  }, 60_000);
  afterAll(async () => {
    await env?.stop();
  });
  beforeEach(async () => {
    active = env;
    await env.reset();
    await seed(q);
  });

  /** Sessions blocked on a lock: how a capture is known to be queued. */
  const queued = async (n: number) => {
    await vi.waitFor(async () => {
      expect((await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`))[0].n).toBe(n);
    }, { timeout: 10_000, interval: 20 });
  };

  it.each(SHAPES.flatMap(([label, a, b, identical]) => [
    [`${label} — A first`, a, b, identical] as const,
    [`${label} — B first`, b, a, identical] as const,
  ]))("%s", async (_l, winner, loser, identical) => {
    // Both wait on the order's row; released, they run in the order they queued.
    const holder = await env.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM orders WHERE id = $1 FOR UPDATE`, [ORDER]);
    const first = captureOrder(winner).catch((e) => e);
    await queued(1);
    const second = captureOrder(loser).catch((e) => e);
    await queued(2);
    await holder.query("COMMIT");
    holder.release();
    expect(await first).toBe(winner.length);
    if (identical) expect(await second).toBe(0);
    else expect(await refusalOf(await second)).toEqual(REFUSED);
    await expectPublished(q, winner);
  }, 30_000);
});
