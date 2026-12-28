import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { configureShopify } from "./support/serviceEnv";
import { Budget } from "@/lib/budget";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";

// Codex whole-branch review of F4-2/3 (35f2719), findings 1 and 2 — fix
// decisions F1 and F2. Real SQL in PGlite: the real route, the real refresh
// (the one writer of a parcel's facts), the gate, the REAL settleSubmission →
// admit → insertAdmission. Mocked: Amphora's by-id read, Shopify's return
// status read and admission's Shopify transport, the ops alert, and
// operation dispatch (`run`: the admitted operations stay pending, as in
// Codex's reproduction).
//
// F1: the gate's observation (each approved parcel's fact_version) is carried
//     into the locked admission, which refuses `observation-changed` when a
//     newer observation or a dispute landed in between.
// F2: only a `refreshed` observation authorizes — an absent Amphora record
//     and a parcel with no Amphora link are investigations, never old facts.

configureShopify();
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

const world = vi.hoisted(() => ({
  amphora: [] as any[],
  /** Runs inside admission, after the gate approved and before the locked CAS. */
  duringAdmission: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => world.amphora.filter((r) => ids.includes(r.id)),
}));
vi.mock("@/db/queries", async () => ({
  getReturnStatusesByIds: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "OPEN"])),
}));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));
vi.mock("@/lib/settlement/run", () => ({ run: async () => ({ status: "pending" }) }));

const lines = vi.hoisted(() => ({ current: [] as SubmissionLineRow[] }));
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      if (name !== "SettlementAdmissionReturn") return { kind: "no-answer", error: "unexpected" };
      if (world.duringAdmission) {
        const step = world.duringAdmission;
        world.duringAdmission = null;
        await step();
      }
      const ls = lines.current;
      return {
        kind: "answer",
        body: {
          data: {
            return: {
              id: "gid://shopify/Return/1",
              status: "OPEN",
              exchangeLineItems: { nodes: [] },
              returnLineItems: {
                pageInfo: { hasNextPage: false },
                nodes: ls.map((l) => ({ id: l.returnLineItemId, quantity: l.quantity, processedQuantity: 0, fulfillmentLineItem: { id: l.fulfillmentLineItemId } })),
              },
              reverseFulfillmentOrders: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    lineItems: {
                      pageInfo: { hasNextPage: false },
                      nodes: ls.map((l) => ({
                        id: `gid://shopify/ReverseFulfillmentOrderLineItem/${l.productsorderId}`,
                        totalQuantity: l.quantity,
                        fulfillmentLineItem: { id: l.fulfillmentLineItemId },
                      })),
                    },
                  },
                ],
              },
              order: { id: "gid://shopify/Order/100", customer: { id: "gid://shopify/Customer/9" }, totalPriceSet: null },
            },
          },
        },
      };
    },
  };
});

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const count = async (table: string) => Number((await q(`SELECT count(*)::int AS n FROM ${table}`))[0].n);
const heldOf = (body: any, submissionId: string) => body.held.filter((h: any) => h.submission === submissionId).map((h: any) => h.reason);
const openCauses = (reg: string) =>
  q(`SELECT cause FROM parcel_investigations WHERE registration_id = $1 AND resolved_at IS NULL ORDER BY cause`, [reg]).then((r) => r.map((x) => x.cause));

async function call() {
  const { GET } = await import("@/app/api/cron/auto-approve/route");
  const res = await GET(new Request("https://example.com/api/cron/auto-approve", { headers: { authorization: "Bearer s3cret" } }));
  return { status: res.status, body: await res.json() };
}

const amphoraRecord = (reg: string, status: string) => ({
  id: `RET ${reg}`, order_id: "SHP 100", external_id: "100", internal_status: status,
  time_received: "2026-08-17T12:56:05", time_processed: "2026-08-17T13:00:00",
  items: [{ sku: "SKU-1", quantity: "1", quantity_received: "1" }],
});

/** One garment, received and counted long ago, stored FINISHED. */
async function finished() {
  const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "all" } });
  lines.current = s.lines;
  await q(`UPDATE parcel_registrations SET status = 'FINISHED', received_at = '2026-08-17T12:56:05Z' WHERE id = $1`, [s.registrationId]);
  return s;
}

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  world.amphora = [];
  world.duringAdmission = null;
  process.env.CRON_SECRET = "s3cret";
  process.env.AUTO_APPROVE_ENABLED = "true";
  delete process.env.AUTO_APPROVE_MAX_PER_RUN;
  delete process.env.AUTO_APPROVE_GRACE_DAYS;
});

describe("F1 — automatic admission is bound to the facts its gate approved", () => {
  it("Codex repro: gate approves stored FINISHED; a second refresh commits FINISHED_REJECTED (terminal_conflict) before the locked admission → held, no reservation, no operation", async () => {
    const s = await finished();
    const reg = s.registrationId!;
    world.amphora = [amphoraRecord(reg, "FINISHED")];
    world.duringAdmission = async () => {
      world.amphora = [amphoraRecord(reg, "FINISHED_REJECTED")];
      const { refreshRegistration } = await import("@/lib/parcels/refresh");
      const second = await refreshRegistration(sys, reg, Budget.of(10_000));
      expect(second.kind).toBe("refreshed");
    };

    const run = await call();
    expect(run.status).toBe(200);
    expect(world.duringAdmission).toBeNull(); // the second observation happened inside admission
    expect(await openCauses(reg)).toEqual(["terminal_conflict"]);
    expect(run.body.admitted).toBe(0);
    expect(heldOf(run.body, s.id)).toEqual(["held:observation-changed"]);
    expect(await count("settlement_operations")).toBe(0);
    expect(await count("receipt_reservations WHERE source <> 'historical'")).toBe(0);
  });

  it("a newer observation (fact_version moved, no dispute) between the gate and the lock → observation-changed; the next run admits", async () => {
    const s = await finished();
    const reg = s.registrationId!;
    world.amphora = [amphoraRecord(reg, "FINISHED")];
    world.duringAdmission = async () => {
      const { refreshRegistration } = await import("@/lib/parcels/refresh");
      expect((await refreshRegistration(sys, reg, Budget.of(10_000))).kind).toBe("refreshed");
    };
    const first = await call();
    expect(heldOf(first.body, s.id)).toEqual(["held:observation-changed"]);
    expect(await count("settlement_operations")).toBe(0);

    const next = await call();
    expect(next.body.admitted).toBe(1);
    expect(await count("settlement_operations")).toBeGreaterThan(0);
  });

  it("F1b (Codex verify of 1651cc3): a line that ALREADY holds a reservation — gate approves RECEIVED; a refresh to FINISHED_REJECTED (a valid transition, no dispute) lands mid-admission → observation-changed, zero operations", async () => {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "all" } });
    lines.current = s.lines;
    const reg = s.registrationId!;
    await q(`UPDATE parcel_registrations SET status = 'RECEIVED', received_at = '2026-08-17T12:56:05Z' WHERE id = $1`, [reg]);
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             VALUES (1, $1, $2, 'SKU-1', 1, 'allocation', 'santi')`, [reg, s.orderId]);
    world.amphora = [amphoraRecord(reg, "RECEIVED")];
    world.duringAdmission = async () => {
      world.amphora = [amphoraRecord(reg, "FINISHED_REJECTED")];
      const { refreshRegistration } = await import("@/lib/parcels/refresh");
      expect((await refreshRegistration(sys, reg, Budget.of(10_000))).kind).toBe("refreshed");
    };

    const run = await call();
    expect(world.duringAdmission).toBeNull();
    expect((await q(`SELECT status FROM parcel_registrations WHERE id = $1`, [reg]))[0].status).toBe("FINISHED_REJECTED");
    expect(await openCauses(reg)).toEqual([]); // no dispute: only the version says the facts moved
    expect(run.body.admitted).toBe(0);
    expect(heldOf(run.body, s.id)).toEqual(["held:observation-changed"]);
    expect(await count("settlement_operations")).toBe(0);
  });

  it("an unchanged observation admits through the real settlement path", async () => {
    const s = await finished();
    world.amphora = [amphoraRecord(s.registrationId!, "FINISHED")];
    const run = await call();
    expect(run.body.held).toEqual([]);
    expect(run.body.admitted).toBe(1);
    expect(await count("receipt_reservations WHERE source <> 'historical'")).toBe(1);
  });
});

describe("F1 — the locked CAS (insertAdmission), each predicate", () => {
  async function seeded() {
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "all" } });
    const plan = planFor(s);
    const version = Number((await q(`SELECT fact_version FROM parcel_registrations WHERE id = $1`, [s.registrationId]))[0].fact_version);
    const admit = async (authority?: Array<{ registrationId: string; factVersion: number }>) =>
      (await import("@/lib/settlement/ledger")).insertAdmission(sys, { ...admissionIdentity(),
        submissionId: s.id, seenSeq: 0, rows: [1], ops: plan.ops, reverseFulfillment: plan.reverseFulfillment, authority,
      });
    return { s, reg: s.registrationId!, version, admit };
  }

  it("authority at the current version, no dispute → admitted", async () => {
    const { reg, version, admit } = await seeded();
    expect(await admit([{ registrationId: reg, factVersion: version }])).toMatchObject({ admitted: true });
  });

  it("authority at an older version → refused observation-changed, nothing written", async () => {
    const { reg, version, admit } = await seeded();
    await q(`UPDATE parcel_registrations SET fact_version = fact_version + 1 WHERE id = $1`, [reg]);
    expect(await admit([{ registrationId: reg, factVersion: version }])).toMatchObject({ admitted: false, guard: { kind: "observation-changed" } });
    expect(await count("settlement_operations")).toBe(0);
    expect(await count("receipt_reservations WHERE source <> 'historical'")).toBe(0);
  });

  it("authority that does not name the parcel → refused", async () => {
    const { admit } = await seeded();
    expect(await admit([])).toMatchObject({ admitted: false, guard: { kind: "observation-changed" } });
  });

  it.each([
    ["status_exception", `UPDATE parcel_registrations SET status_exception = 'EXCEPTION' WHERE id = $1`],
    ["provider_status", `UPDATE parcel_registrations SET provider_status = 'CANCELLED' WHERE id = $1`],
    ...(["terminal_conflict", "provider_status", "status_exception"] as const).map((cause) => [
      `open ${cause} investigation`,
      `INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, detail, blocked_since) VALUES ('reg:' || $1, $1::uuid, '100', '${cause}', 'x', now())`,
    ]),
  ])("%s at the current version → refused", async (_name, statement) => {
    const { reg, version, admit } = await seeded();
    await q(statement, [reg]);
    expect(await admit([{ registrationId: reg, factVersion: version }])).toMatchObject({ admitted: false, guard: { kind: "observation-changed" } });
    expect(await count("settlement_operations")).toBe(0);
  });

  it("a manual path (no authority) keeps the stored-count rule: a dispute does not refuse it here", async () => {
    const { reg, admit } = await seeded();
    await q(
      `INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, detail, blocked_since) VALUES ('reg:' || $1, $1::uuid, '100', 'terminal_conflict', 'x', now())`,
      [reg]
    );
    expect(await admit()).toMatchObject({ admitted: true });
  });
});

describe("F2 — only a refreshed observation authorizes", () => {
  it("Codex repro: Amphora has no record under the stored id → held, investigation no_registration_record, nothing admitted, fact_version unchanged", async () => {
    const s = await finished();
    const reg = s.registrationId!;
    world.amphora = []; // the by-id read returns nothing
    const before = (await q(`SELECT fact_version FROM parcel_registrations WHERE id = $1`, [reg]))[0].fact_version;

    const run = await call();
    expect(run.status).toBe(200);
    expect(run.body.admitted).toBe(0);
    expect(heldOf(run.body, s.id)).toEqual([`observation:absent:RET ${reg}`]);
    expect(await openCauses(reg)).toEqual(["no_registration_record"]);
    expect(await count("settlement_operations")).toBe(0);
    expect(await count("receipt_reservations WHERE source <> 'historical'")).toBe(0);
    expect((await q(`SELECT fact_version FROM parcel_registrations WHERE id = $1`, [reg]))[0].fact_version).toBe(before);
  });

  it("a live parcel with no Amphora return stored → held, investigation no_amphora_link, nothing admitted", async () => {
    const s = await finished();
    const reg = s.registrationId!;
    await q(`UPDATE parcel_registrations SET amphora_return_id = NULL WHERE id = $1`, [reg]);

    const run = await call();
    expect(run.body.admitted).toBe(0);
    expect(heldOf(run.body, s.id)).toEqual(["observation:no-amphora-link"]);
    expect(await openCauses(reg)).toEqual(["no_amphora_link"]);
    expect(await count("settlement_operations")).toBe(0);
  });

  it("observationHold is exhaustive: refreshed authorizes, every refused write waits", async () => {
    const { observationHold } = await import("@/lib/settlement/autoApprove");
    const base = { registrationId: "r", orderId: "100" };
    expect(observationHold({ kind: "refreshed", ...base } as any)).toBeNull();
    for (const kind of ["stale-observation", "number-claim-lost", "membership-changed"] as const) {
      expect(observationHold({ kind, ...base })).toMatchObject({ kind: "wait", wait: "observation-refused" });
    }
    expect(observationHold({ kind: "unreadable", ...base, error: "503", failure: null })).toMatchObject({ kind: "wait" });
    expect(observationHold({ kind: "not-refreshable", registrationId: "r", reason: "not-live", why: "x" })).toMatchObject({ kind: "wait" });
  });
});
