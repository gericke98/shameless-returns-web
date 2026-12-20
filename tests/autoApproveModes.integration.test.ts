import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { sys } from "./support/verified";
import { censusRun } from "./support/decisions";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { configureShopify } from "./support/serviceEnv";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";

// F4 cutover B3 — the acceptance tests of codex_plan_r1 P1-7 ("Auto-approve
// integration") and codex_plan_r2 §6 (D2, D3), over the real SQL: the real
// route and its modes, the real evidence → observe → persist/project split,
// the real gate, the REAL admission prepare (Shopify's return answered by a
// mocked transport) and the real guarded commit with its admission record.
// Mocked: Amphora's by-id read, Shopify's return statuses, the ops alert
// sender, operation dispatch (`run`), and the workflow starters (counted).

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
  shopifyThrows: false,
  prepareThrows: false,
  alerts: [] as string[],
  parcelEffectStarts: 0,
  workflowStarts: 0,
  commits: 0,
  /** Wraps the guarded commit (insertAdmission): runs between prepare and the commit, or around it. */
  aroundCommit: null as null | ((commit: () => Promise<any>) => Promise<any>),
  /** What `run` does to each admitted operation. */
  runs: "pending" as "pending" | "reject" | "throw" | "hold",
  lines: [] as SubmissionLineRow[],
  onAmphora: null as null | (() => void),
}));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    world.onAmphora?.();
    return world.amphora.filter((r) => ids.includes(r.id));
  },
}));
vi.mock("@/db/queries", async () => ({
  getReturnStatusesByIds: async (ids: string[]) => {
    if (world.shopifyThrows) throw new Error("HTTP error! status: 503");
    return Object.fromEntries(ids.map((id) => [id, "OPEN"]));
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async (subject: string) => void world.alerts.push(subject) }));
vi.mock("@/lib/lifecycle/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/dispatch")>()),
  startParcelEffects: async () => {
    world.parcelEffectStarts += 1;
    return { started: 0, failed: 0 };
  },
}));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async () => {
    world.workflowStarts += 1;
  },
}));
vi.mock("@/lib/settlement/ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/ledger")>();
  return {
    ...actual,
    insertAdmission: async (...args: Parameters<typeof actual.insertAdmission>) => {
      world.commits += 1;
      const commit = () => actual.insertAdmission(...args);
      return world.aroundCommit ? world.aroundCommit(commit) : commit();
    },
  };
});
vi.mock("@/lib/settlement/admission", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/admission")>();
  return {
    ...actual,
    prepareAdmission: async (...args: Parameters<typeof actual.prepareAdmission>) => {
      if (world.prepareThrows) throw new Error("prepare exploded");
      return actual.prepareAdmission(...args);
    },
  };
});
vi.mock("@/lib/settlement/run", () => ({
  run: async (_cap: unknown, opId: string) => {
    const { pg } = env;
    if (world.runs === "throw") throw new Error("dispatch exploded");
    if (world.runs === "reject") await pg.query(`UPDATE settlement_operations SET state = 'rejected', error = 'test' WHERE id = $1`, [opId]);
    if (world.runs === "hold") {
      await pg.query(
        `INSERT INTO settlement_holds (id, submission_id, cause, detail)
         SELECT gen_random_uuid(), submission_id, 'exchange-rejected', '{}'::jsonb FROM settlement_operations WHERE id = $1`,
        [opId]
      );
    }
    return { status: "pending" };
  },
}));
vi.mock("@/lib/settlement/shopify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/shopify")>();
  return {
    ...actual,
    shopifyGraphQL: async (query: string) => {
      const name = /(?:query|mutation) (\w+)/.exec(query)![1];
      if (name !== "SettlementAdmissionReturn") return { kind: "no-answer", error: "unexpected" };
      const ls = world.lines;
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

async function call(path = "/api/cron/auto-approve") {
  const { GET } = await import("@/app/api/cron/auto-approve/route");
  const res = await GET(new Request(`https://example.com${path}`, { headers: { authorization: "Bearer s3cret" } }));
  return { status: res.status, body: await res.json() };
}
const DRY = "/api/cron/auto-approve?dry=1";

/** Everything any mode could write, as one comparable value. */
const sideEffects = async () => ({
  db: (
    await q(`SELECT
      (SELECT count(*) FROM ops_alerts)::int AS alerts,
      (SELECT count(*) FROM parcel_investigations)::int AS investigations,
      (SELECT count(*) FROM settlement_operations)::int AS operations,
      (SELECT count(*) FROM settlement_admissions)::int AS admissions,
      (SELECT count(*) FROM settlement_holds)::int AS holds,
      (SELECT count(*) FROM receipt_reservations)::int AS reservations,
      (SELECT count(*) FROM shipment_effects)::int AS effects,
      (SELECT count(*) FROM amphora_stock_holds)::int AS stock_holds,
      (SELECT COALESCE(sum(fact_version), 0)::int FROM parcel_registrations) AS fact_versions,
      (SELECT string_agg(COALESCE(status, '-'), ',' ORDER BY id) FROM parcel_registrations) AS statuses,
      (SELECT count(*) FROM return_submissions WHERE last_settle_check_at IS NOT NULL)::int AS stamped,
      (SELECT COALESCE(sum(admission_seq), 0)::int FROM return_submissions) AS fences`)
  )[0],
  alerts: world.alerts.length,
  parcelEffectStarts: world.parcelEffectStarts,
  workflowStarts: world.workflowStarts,
});

/** The Amphora record of a parcel: counted, `units` received of its one SKU, long ago. */
const amphoraRecord = (reg: string, sku: string, status: string, units = 1) => ({
  id: `RET ${reg}`, order_id: "SHP 100", external_id: "100", internal_status: status,
  time_received: "2026-08-17T12:56:05", time_processed: "2026-08-17T13:00:00",
  items: [{ sku, quantity: "1", quantity_received: String(units) }],
});

/** One garment; the STORED facts say nothing came yet (PENDING, not counted). */
async function storedPending(orderId = "100", po = 1) {
  const s = await seedSubmission(env.pg, { orderId, lines: [line(po)], parcel: { received: "none" } });
  world.lines.push(...s.lines);
  return s;
}

/** One garment, stored RECEIVED and counted long ago. */
async function storedReceived(orderId = "100", po = 1) {
  const s = await seedSubmission(env.pg, { orderId, lines: [line(po)], parcel: { received: "all" } });
  world.lines.push(...s.lines);
  await q(`UPDATE parcel_registrations SET received_at = '2026-08-17T12:56:05Z' WHERE id = $1`, [s.registrationId]);
  return s;
}

const decisionOf = (body: any, submission: string) => body.decisions.find((d: any) => d.submission === submission);
/** The decision, without what only an armed commit adds. */
const decided = (d: any) => ({ evidence: d.evidence, gate: d.gate, prepare: d.prepare });
const stripIds = (prepare: any) =>
  prepare.kind === "ready" ? { kind: "ready", operations: prepare.operations.map((o: any) => ({ kind: o.kind, amountCents: o.amountCents, currency: o.currency, members: o.members })) } : prepare;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  Object.assign(world, {
    amphora: [], shopifyThrows: false, prepareThrows: false, alerts: [], parcelEffectStarts: 0, workflowStarts: 0,
    commits: 0, aroundCommit: null, runs: "pending", lines: [], onAmphora: null,
  });
  process.env.CRON_SECRET = "s3cret";
  process.env.AUTO_APPROVE_ENABLED = "true";
  delete process.env.AUTO_APPROVE_MAX_PER_RUN;
  delete process.env.AUTO_APPROVE_GRACE_DAYS;
});

describe("P1-7 / R2-3 — the same frozen evidence through dry and armed gives the same decision", () => {
  it("stored PENDING, Amphora now FINISHED and counted: dry projects the observation and would admit; armed persists it and admits the same operations", async () => {
    const s = await storedPending();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "FINISHED")];

    const before = await sideEffects();
    const dry = await call(DRY);
    expect(dry.status).toBe(200);
    expect(await sideEffects()).toEqual(before); // nothing written, sent or started
    const forecast = decisionOf(dry.body, s.id);
    expect(forecast).toMatchObject({
      evidence: { kind: "complete" },
      gate: [{ registrationId: s.registrationId, verdict: "settle", reason: null }],
      prepare: { kind: "ready", operations: [{ kind: "process_refund", amountCents: 4500, currency: "EUR", members: [1] }] },
      capReached: false,
      commitDependent: ["observation-write", "observation-version", "submission-fence", "receipt-under-lock", "run-cap"],
    });
    expect(forecast.commit).toBeUndefined();
    expect(dry.body).toMatchObject({ mode: "manual-dry", admitted: 1 });

    const armed = await call();
    const actual = decisionOf(armed.body, s.id);
    expect({ ...decided(actual), prepare: stripIds(actual.prepare) }).toEqual({ ...decided(forecast), prepare: stripIds(forecast.prepare) });
    // The operations the armed report names are the ones it committed (D9 correlation).
    expect(actual.prepare.operations.map((o: any) => o.id)).toEqual(actual.commit.operationIds);
    expect(actual.commit).toMatchObject({ kind: "admitted", readBack: false });
    expect(armed.body).toMatchObject({ mode: "armed", admitted: 1 });
    // What armed committed is exactly what dry forecast.
    const ops = await q(`SELECT kind, amount_cents, currency, members FROM settlement_operations ORDER BY kind`);
    expect(ops).toEqual(forecast.prepare.operations.map((o: any) => ({ kind: o.kind, amount_cents: o.amountCents, currency: o.currency, members: o.members })));
  });

  it("stored RECEIVED and counted, Amphora now FINISHED_REJECTED: dry no longer decides from the stale stored facts — both modes hold rejected_by_warehouse", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "FINISHED_REJECTED")];
    const dry = await call(DRY);
    const forecast = decisionOf(dry.body, s.id);
    expect(forecast.gate).toEqual([{ registrationId: s.registrationId, verdict: "investigate", reason: "status:FINISHED_REJECTED" }]);
    expect(forecast.prepare).toEqual({ kind: "not-evaluated" });
    expect(dry.body.admitted).toBe(0);

    const armed = await call();
    expect(decided(decisionOf(armed.body, s.id))).toEqual(decided(forecast));
    expect(await q(`SELECT cause FROM parcel_investigations`)).toEqual([{ cause: "rejected_by_warehouse" }]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("stored counted 1, Amphora's finished count now 0: the projected coverage is short in dry exactly as the persisted one is armed", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED", 0)];
    const dry = await call(DRY);
    const forecast = decisionOf(dry.body, s.id);
    expect(forecast.gate[0]).toMatchObject({ verdict: "shortfall" });
    const armed = await call();
    expect(decided(decisionOf(armed.body, s.id))).toEqual(decided(forecast));
  });

  it("evidence completeness is typed: an Amphora record that is absent and a Shopify status that is missing", async () => {
    const s = await storedReceived();
    world.amphora = []; // absent
    const dry = await call(DRY);
    expect(decisionOf(dry.body, s.id).evidence).toEqual({
      kind: "incomplete",
      missing: [{ source: "amphora", registrationId: s.registrationId, reason: "absent", callId: expect.any(String) }],
    });
  });
});

describe("M2 / D3 — manual-dry has read capabilities only, including on exception paths", () => {
  it("the manual-dry capabilities carry no alert and no writer, and never mint the cron's write credential", async () => {
    const { capabilitiesFor } = await import("@/lib/settlement/autoApproveCapabilities");
    const armedWith = vi.fn(() => {
      throw new Error("a dry run asked for a write credential");
    });
    const caps = capabilitiesFor("manual-dry", armedWith as any);
    expect(Object.keys(caps).sort()).toEqual(["mode", "read"]);
    expect(Object.keys(capabilitiesFor("unarmed", armedWith as any)).sort()).toEqual(["alert", "mode", "read"]);
    expect(armedWith).not.toHaveBeenCalled();
  });

  it("a candidate that throws: manual-dry sends and writes nothing; unarmed alerts it", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.prepareThrows = true;
    const before = await sideEffects();
    const dry = await call(DRY);
    expect(dry.status).toBe(200);
    expect(dry.body.held).toEqual([{ order: "#100", submission: s.id, reason: "threw", kind: "wait" }]);
    expect(await sideEffects()).toEqual(before);

    delete process.env.AUTO_APPROVE_ENABLED;
    const unarmed = await call();
    expect(unarmed.body.mode).toBe("unarmed");
    // ONE durable alert per run for every candidate that threw (never a direct send).
    expect(world.alerts).toEqual([]);
    expect(await q(`SELECT dedupe_key, subject FROM ops_alerts`)).toEqual([
      { dedupe_key: `auto-approve-threw:${unarmed.body.runId}`, subject: "[returns] AUTO-APPROVE HELD — 1 submission(s) failed before any payout" },
    ]);
  });

  it("a Shopify failure: manual-dry answers 502 with no outbox entry; unarmed queues the refusal", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.shopifyThrows = true;
    const before = await sideEffects();
    expect((await call(DRY)).status).toBe(502);
    expect(await sideEffects()).toEqual(before);

    delete process.env.AUTO_APPROVE_ENABLED;
    expect((await call()).status).toBe(502);
    expect(await q(`SELECT count(*)::int AS n FROM ops_alerts WHERE dedupe_key LIKE 'auto-approve-refused:%'`)).toEqual([{ n: 1 }]);
  });

  it("unarmed reads live evidence and reports it, and writes nothing either", async () => {
    const s = await storedPending();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "FINISHED")];
    delete process.env.AUTO_APPROVE_ENABLED;
    const before = await sideEffects();
    const run = await call();
    expect(run.body).toMatchObject({ mode: "unarmed", admitted: 1 });
    expect(decisionOf(run.body, s.id).prepare.kind).toBe("ready");
    expect(await sideEffects()).toEqual(before);
  });
});

describe("R2-2 / D2-A — the cap is counted at commit, from the admission records", () => {
  for (const runs of ["reject", "throw", "hold"] as const) {
    it(`an admission whose operation then ${runs}s keeps its capacity spent: cap 1 admits one submission`, async () => {
      process.env.AUTO_APPROVE_MAX_PER_RUN = "1";
      const a = await storedReceived("100", 1);
      const b = await storedReceived("100", 2);
      world.amphora = [amphoraRecord(a.registrationId!, "SKU-1", "RECEIVED"), amphoraRecord(b.registrationId!, "SKU-2", "RECEIVED")];
      world.runs = runs;
      const run = await call();
      expect(run.status).toBe(200);
      expect(run.body).toMatchObject({ admitted: 1, capped: true });
      expect(await q(`SELECT run_id FROM settlement_admissions`)).toEqual([{ run_id: run.body.runId }]);
      expect(world.commits).toBe(1);
    });
  }

  it("the guarded commit itself refuses past the run's cap — nothing written", async () => {
    const a = await storedReceived("100", 1);
    const b = await storedReceived("100", 2);
    const { prepareAdmission, commitAdmission } = await import("@/lib/settlement/admission");
    const runId = randomUUID();
    const pa = await prepareAdmission(a.id, [1]);
    const pb = await prepareAdmission(b.id, [2]);
    if (pa.kind !== "ready" || pb.kind !== "ready") throw new Error("not ready");
    expect(await commitAdmission(sys, pa, { admissionId: randomUUID(), runId, slot: { index: 1, cap: 1 } })).toMatchObject({ kind: "admitted", runAdmissions: 1 });
    expect(await commitAdmission(sys, pb, { admissionId: randomUUID(), runId, slot: { index: 1, cap: 1 } })).toEqual({
      kind: "refused", submissionId: b.id, refusal: { kind: "cap-reached" }, runAdmissions: 1,
    });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations WHERE submission_id = $1`, [b.id])).toEqual([{ n: 0 }]);
    expect(await q(`SELECT admission_seq FROM return_submissions WHERE id = $1`, [b.id])).toEqual([{ admission_seq: 0 }]);
  });

  it("a fractional cap is refused: no run, the operator told (manual-dry: told nothing)", async () => {
    await storedReceived();
    process.env.AUTO_APPROVE_MAX_PER_RUN = "5.5";
    const before = await sideEffects();
    const dry = await call(DRY);
    expect(dry.status).toBe(500);
    expect(dry.body.invalid).toEqual([{ name: "AUTO_APPROVE_MAX_PER_RUN", value: "5.5", rule: "a non-negative integer" }]);
    expect(await sideEffects()).toEqual(before);
    const armed = await call();
    expect(armed.status).toBe(500);
    expect(world.commits).toBe(0);
    expect(await q(`SELECT subject FROM ops_alerts`)).toEqual([{ subject: expect.stringContaining("configuration is invalid") }]);
  });
});

describe("D2-A — an uncertain commit is resolved from the admission record", () => {
  it("the answer is lost AFTER the commit: read back by its id — admitted, counted, its operations named", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.aroundCommit = async (commit) => {
      await commit();
      throw new Error("connection terminated after COMMIT was sent");
    };
    const run = await call();
    expect(run.body.admitted).toBe(1);
    const d = decisionOf(run.body, s.id);
    expect(d.commit).toMatchObject({ kind: "admitted", readBack: true });
    const [record] = await q(`SELECT id, operation_ids FROM settlement_admissions`);
    expect(d.commit.admissionId).toBe(record.id);
    expect(d.commit.operationIds).toEqual(record.operation_ids);
    expect(world.commits).toBe(1);
  });

  it("the commit fails, no record visible, while an EARLIER admission's operations exist for the submission: outcome unknown — never admitted, never called not-committed", async () => {
    // Line 1 was admitted by an earlier run; line 2 is this run's.
    const s = await seedSubmission(env.pg, { lines: [line(1), line(2)], parcel: { received: "all" } });
    world.lines.push(...s.lines);
    await q(`UPDATE parcel_registrations SET received_at = '2026-08-17T12:56:05Z' WHERE id = $1`, [s.registrationId]);
    const { admit } = await import("@/lib/settlement/admission");
    expect(await admit(sys, s.id, [1])).toMatchObject({ ok: true });
    world.amphora = [{ ...amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED"), items: [
      { sku: "SKU-1", quantity: "1", quantity_received: "1" }, { sku: "SKU-2", quantity: "1", quantity_received: "1" }] }];
    world.aroundCommit = async () => {
      throw new Error("connection refused");
    };
    const run = await call();
    expect(run.body.admitted).toBe(0);
    expect(decisionOf(run.body, s.id).commit).toMatchObject({ kind: "commit-unknown", slot: 1 });
    expect(run.body.held).toEqual([{ order: "#100", submission: s.id, reason: "threw", kind: "wait" }]);
    expect(await q(`SELECT subject, body FROM ops_alerts WHERE dedupe_key = $1`, [`auto-approve-threw:${run.body.runId}`])).toEqual([
      { subject: expect.stringMatching(/^\[returns\] AUTO-APPROVE (FAILED|HELD) — 1 submission/), body: expect.stringContaining("#100") },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 1 }]); // the earlier one only
  });

  it("a competing hold moves the fence and the answer is lost: no record — unknown, nothing of this admission in the ledger", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.aroundCommit = async (commit) => {
      await q(`UPDATE return_submissions SET admission_seq = admission_seq + 1 WHERE id = $1`, [s.id]);
      await q(`INSERT INTO settlement_holds (id, submission_id, cause, detail) VALUES (gen_random_uuid(), $1, 'stock-short', '{}'::jsonb)`, [s.id]);
      await commit();
      throw new Error("socket hang up");
    };
    const run = await call();
    expect(run.body.admitted).toBe(0);
    expect(decisionOf(run.body, s.id).commit).toMatchObject({ kind: "commit-unknown" });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("R1-A2: cap 1, the first commit's outcome is unknown — its slot stays spent, the second candidate is never committed", async () => {
    process.env.AUTO_APPROVE_MAX_PER_RUN = "1";
    const a = await storedReceived("100", 1);
    const b = await storedReceived("100", 2);
    world.amphora = [amphoraRecord(a.registrationId!, "SKU-1", "RECEIVED"), amphoraRecord(b.registrationId!, "SKU-2", "RECEIVED")];
    world.aroundCommit = async () => {
      throw new Error("connection terminated while the transaction was in flight");
    };
    const run = await call();
    expect(world.commits).toBe(1);
    expect(run.body).toMatchObject({ admitted: 0, capped: true });
    const tried = run.body.decisions.filter((d: any) => d.commit);
    expect(tried).toEqual([expect.objectContaining({ commit: expect.objectContaining({ kind: "commit-unknown", slot: 1 }) })]);
  });
});

describe("R2-3 / P1-3 — contention is typed, never retried; the commit revalidates what prepare read (D3)", () => {
  it("the fence moves between prepare and commit: one commit attempt, held admission-contended (a wait)", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.aroundCommit = async (commit) => {
      await q(`UPDATE return_submissions SET admission_seq = admission_seq + 1 WHERE id = $1`, [s.id]);
      return commit();
    };
    const run = await call();
    expect(world.commits).toBe(1);
    expect(run.body.held).toEqual([{ order: "#100", submission: s.id, reason: "held:admission-contended", kind: "wait" }]);
    expect(decisionOf(run.body, s.id).commit).toMatchObject({ kind: "refused", refusal: { kind: "contention" } });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("the receipt's capacity changes between prepare and commit (another line takes the unit): refused receipt short under the lock", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.aroundCommit = async (commit) => {
      // Another line of the same parcel and SKU is allocated the one unit received, with no new
      // observation (fact_version unchanged): only the coverage predicate under the lock can see it.
      const other = await seedSubmission(env.pg, { orderId: "100", lines: [line(9)], parcel: false });
      await q(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
               VALUES ($1, '100', $2, 'gid://shopify/Return/1', 'lifecycle')`, [s.registrationId, other.id]);
      await q(`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                 shopify_return_line_item_id, sku, quantity, source)
               VALUES ($1, 'live', '100', 9, $2, $3, 'SKU-1', 1, 'checked_request')`,
              [s.registrationId, other.id, other.lines[0].returnLineItemId]);
      await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
               VALUES (9, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [s.registrationId]);
      return commit();
    };
    const run = await call();
    expect(decisionOf(run.body, s.id).commit).toMatchObject({ kind: "refused", refusal: { kind: "receipt", outcome: "short", productsorderId: 1 } });
    expect(run.body.held[0]).toMatchObject({ kind: "shortfall" });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("the membership changes between prepare and commit (a human disposes the line): refused disposed, typed", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    world.aroundCommit = async (commit) => {
      const run = await censusRun(q, { only: [1] });
      await q(`INSERT INTO line_dispositions (productsorder_id, order_id, disposition, decided_by, evidence, decision_id, decision, census_run_id) VALUES (1, '100', 'not-a-return', 'santi', '{"why":"test"}'::jsonb, gen_random_uuid(), '{}'::jsonb, $1)`, [run]);
      return commit();
    };
    const run = await call();
    expect(decisionOf(run.body, s.id).commit).toMatchObject({ kind: "refused", refusal: { kind: "disposed", productsorderId: 1, disposition: "not-a-return" } });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 0 }]);
  });
});

describe("D8-A — the route-wide deadline runs out before Shopify is read", () => {
  it("armed: Shopify never asked, nothing decided or admitted, budget-exhausted reported and alerted durably", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "RECEIVED")];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      world.onAmphora = () => vi.setSystemTime(Date.now() + 61_000); // the Amphora read spends the 60 s work budget
      const run = await call();
      expect(run.status).toBe(200);
      expect(run.body).toMatchObject({ mode: "armed", admitted: 0, scanned: 0, budgetExhausted: true, decisions: [] });
      expect(run.body.evidence.shopify).toMatchObject({ status: "budget-exhausted", requested: 1 });
      expect(run.body.evidenceCalls.map((c: any) => [c.source, c.outcome, c.evidence])).toEqual([
        ["amphora-registrations", "answered", "complete"],
        ["shopify-return-statuses", "answered", "incomplete"],
      ]);
      expect(world.commits).toBe(0);
      expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([
        { dedupe_key: expect.stringMatching(/^evidence-incomplete:auto-approve:shopify-return-statuses:budget-exhausted:/) },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("D9-A — stable correlation after serialization (ids, never object identity)", () => {
  it("dry: every decision, observation and gap names its evidence call by id, and the JSON round-trip keeps it", async () => {
    const ready = await storedPending("100", 1);
    const gone = await storedReceived("101", 2);
    world.amphora = [amphoraRecord(ready.registrationId!, "SKU-1", "FINISHED")]; // the second parcel's record is absent
    const dry = await call(DRY);
    const body = JSON.parse(JSON.stringify(dry.body));
    expect(body).toEqual(dry.body);

    const calls = new Map(body.evidenceCalls.map((c: any) => [c.callId, c]));
    expect(calls.size).toBe(body.evidenceCalls.length); // ids are unique
    const amphoraCall = body.evidenceCalls.find((c: any) => c.source === "amphora-registrations");
    expect(amphoraCall.subjects.sort()).toEqual([ready.registrationId, gone.registrationId].sort());
    for (const o of body.observations) expect(o.callId).toBe(amphoraCall.callId);

    const d = decisionOf(body, ready.id);
    expect(calls.get(d.prepareCallId)).toMatchObject({ source: "admission-prepare", subjects: [ready.id], outcome: "answered", evidence: "complete" });
    const missing = decisionOf(body, gone.id).evidence;
    expect(missing).toEqual({ kind: "incomplete", missing: [{ source: "amphora", registrationId: gone.registrationId, reason: "absent", callId: amphoraCall.callId }] });
  });

  it("armed: the operation ids the report names are the ids committed, in the admission record and the ledger", async () => {
    const s = await storedPending();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "FINISHED")];
    const armed = await call();
    const d = decisionOf(JSON.parse(JSON.stringify(armed.body)), s.id);
    const named = d.prepare.operations.map((o: any) => o.id);
    expect(d.commit.operationIds).toEqual(named);
    const [record] = await q(`SELECT id, operation_ids FROM settlement_admissions`);
    expect(record).toEqual({ id: d.commit.admissionId, operation_ids: named });
    expect((await q(`SELECT id FROM settlement_operations ORDER BY id`)).map((r) => r.id)).toEqual([...named].sort());
    expect(armed.body.evidenceCalls.find((c: any) => c.callId === d.prepareCallId)).toMatchObject({ source: "admission-prepare" });
  });
});

describe("R1-A1 — a fresh read without a usable count never pays from an older stored count (dry and armed)", () => {
  /** Stored: RECEIVED and counted 1 long ago. Fresh: the same parcel, FINISHED, with `items` / `time_processed` as given. */
  const fresh = (reg: string, patch: Record<string, unknown>) => ({ ...amphoraRecord(reg, "SKU-1", "FINISHED"), ...patch });
  const cases: Array<{ name: string; patch: Record<string, unknown>; state: string; verdict: string; reason: string }> = [
    { name: "an empty finished count", patch: { items: [] }, state: "unreadable_count", verdict: "investigate", reason: "receipt:unreadable_count:1" },
    {
      name: "a malformed finished count",
      patch: { items: [{ sku: "SKU-1", quantity: "1", quantity_received: "one" }] },
      state: "unreadable_count",
      verdict: "investigate",
      reason: "receipt:unreadable_count:1",
    },
    { name: "an unfinished count", patch: { time_processed: null }, state: "not_counted", verdict: "investigate", reason: "receipt:not_counted:1" },
  ];
  for (const c of cases) {
    it(`stored counted 1, then ${c.name}: dry forecasts no admission, armed admits nothing; the old count stays as audit only`, async () => {
      const s = await storedReceived();
      world.amphora = [fresh(s.registrationId!, c.patch)];

      const dry = await call(DRY);
      const forecast = decisionOf(dry.body, s.id);
      expect(forecast.gate).toEqual([{ registrationId: s.registrationId, verdict: c.verdict, reason: c.reason }]);
      expect(forecast.prepare).toEqual({ kind: "not-evaluated" });
      expect(dry.body.admitted).toBe(0);

      const armed = await call();
      expect(decided(decisionOf(armed.body, s.id))).toEqual(decided(forecast));
      expect(armed.body.admitted).toBe(0);
      expect(world.commits).toBe(0);
      expect(await q(`SELECT count(*)::int AS n FROM receipt_reservations`)).toEqual([{ n: 0 }]);
      expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
      expect(await q(`SELECT received_items, count_state FROM parcel_registrations WHERE id = $1`, [s.registrationId])).toEqual([
        { received_items: { "SKU-1": 1 }, count_state: c.state },
      ]);
    });
  }

  it("stored counted 1, then an explicit finished zero: a real count — short in both modes, and stored as the current count", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "FINISHED", 0)];
    const dry = await call(DRY);
    const forecast = decisionOf(dry.body, s.id);
    expect(forecast.gate[0]).toMatchObject({ verdict: "shortfall", reason: "receipt:short:1" });
    const armed = await call();
    expect(decided(decisionOf(armed.body, s.id))).toEqual(decided(forecast));
    expect(await q(`SELECT received_items, count_state FROM parcel_registrations WHERE id = $1`, [s.registrationId])).toEqual([
      { received_items: { "SKU-1": 0 }, count_state: "counted" },
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("the locked commit re-decides from the CURRENT count: a count that turned unreadable between prepare and commit is refused under the lock", async () => {
    const s = await storedReceived();
    const { prepareAdmission, commitAdmission } = await import("@/lib/settlement/admission");
    const prepared = await prepareAdmission(s.id, [1]);
    if (prepared.kind !== "ready") throw new Error("not ready");
    await q(`UPDATE parcel_registrations SET count_state = 'unreadable_count', count_detail = 'no-received-items' WHERE id = $1`, [s.registrationId]);
    expect(await commitAdmission(sys, prepared, { admissionId: randomUUID(), runId: randomUUID() })).toMatchObject({
      kind: "refused",
      refusal: { kind: "receipt", outcome: "unreadable_count", productsorderId: 1 },
    });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 0 }]);
  });

  it("the reserved money-only exception: a line that already holds its reservation stays covered whatever the current count says", async () => {
    const s = await storedReceived();
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [s.registrationId]);
    await q(`UPDATE parcel_registrations SET count_state = 'unreadable_count', count_detail = 'no-received-items' WHERE id = $1`, [s.registrationId]);
    const { receiptCoverage } = await import("@/lib/parcels/receipt");
    expect((await receiptCoverage([1])).map((c) => c.outcome)).toEqual(["covered"]);
  });

  it("the database refuses any non-historical reservation of a parcel whose current count is not `counted`", async () => {
    const s = await storedReceived();
    await q(`UPDATE parcel_registrations SET count_state = 'unreadable_count', count_detail = 'no-received-items' WHERE id = $1`, [s.registrationId]);
    await expect(
      q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
         VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [s.registrationId])
    ).rejects.toThrow(/no current count \(unreadable_count\)/);
    // A stored count without a recorded validity is refused by the table itself.
    await expect(q(`UPDATE parcel_registrations SET count_state = NULL, count_detail = NULL WHERE id = $1`, [s.registrationId])).rejects.toThrow(
      /parcel_registrations_count_current_check/
    );
  });
});

describe("R1-A4 — a parcel with an undecided identity conflict pays nothing, in either mode, until it is decided", () => {
  const contest = (registrationId: string) =>
    q(
      `INSERT INTO provider_identity_conflicts (registration_id, resource, correlation_key, kind, bound_id, observed_ids, source)
       VALUES ($1, 'returns', 'sub-key', 'ambiguous', NULL, '{"RET 1","RET 2"}', 'amphora-create') RETURNING id`,
      [registrationId]
    ).then((r) => String(r[0].id));

  it("dry and armed agree: identity-contested, nothing admitted; the locked commit refuses it too; decided → admitted", async () => {
    const s = await storedReceived();
    world.amphora = [amphoraRecord(s.registrationId!, "SKU-1", "FINISHED")];
    const { prepareAdmission, commitAdmission } = await import("@/lib/settlement/admission");
    const prepared = await prepareAdmission(s.id, [1]);
    if (prepared.kind !== "ready") throw new Error("not ready");
    const conflictId = await contest(s.registrationId!);

    const dry = await call(DRY);
    const forecast = decisionOf(dry.body, s.id);
    expect(forecast.gate).toEqual([{ registrationId: s.registrationId, verdict: "wait", reason: "receipt:identity_contested:1" }]);
    const armed = await call();
    expect(decided(decisionOf(armed.body, s.id))).toEqual(decided(forecast));
    expect(armed.body.admitted).toBe(0);
    // A commit prepared before the conflict is refused under the lock.
    expect(await commitAdmission(sys, prepared, { admissionId: randomUUID(), runId: randomUUID() })).toMatchObject({
      kind: "refused",
      refusal: { kind: "receipt", outcome: "identity_contested", productsorderId: 1 },
    });
    expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 0 }]);

    await q(`UPDATE provider_identity_conflicts SET resolution = 'binding-stands', resolved_by = 'santi', resolution_evidence = 'ours', resolved_at = now() WHERE id = $1`, [conflictId]);
    expect((await call()).body.admitted).toBe(1);
  });
});

describe("R1-A13 — one admission dispute set: dry and armed agree on the final slot", () => {
  it("cap 1: A has an unresolved status_exception investigation and a cleared exception; dry forecasts B, armed admits B", async () => {
    process.env.AUTO_APPROVE_MAX_PER_RUN = "1";
    const a = await storedReceived("100", 1);
    const b = await storedReceived("100", 2);
    // A's earlier incident: its investigation is still open, the stored exception already cleared.
    await q(
      `INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, detail, blocked_since)
       VALUES ('reg:' || $1, $1::uuid, '100', 'status_exception', 'EXCEPTION_DAMAGED earlier', now())`,
      [a.registrationId]
    );
    await q(`UPDATE parcel_registrations SET status_exception = NULL WHERE id = $1`, [a.registrationId]);
    // A is evaluated first (never checked; B was), ahead of B for the one slot.
    await q(`UPDATE return_submissions SET last_settle_check_at = now() - interval '1 day' WHERE id = $1`, [b.id]);
    world.amphora = [amphoraRecord(a.registrationId!, "SKU-1", "FINISHED"), amphoraRecord(b.registrationId!, "SKU-2", "FINISHED")];

    const dry = await call(DRY);
    const da = decisionOf(dry.body, a.id);
    const db = decisionOf(dry.body, b.id);
    expect(da.gate[0]).toMatchObject({ verdict: "investigate", reason: "receipt:facts-disputed:status_exception" });
    expect(db.prepare.kind).toBe("ready");
    expect(dry.body.decisions.map((d: any) => d.submission)).toEqual([a.id, b.id]);

    const armed = await call();
    expect(decided(decisionOf(armed.body, a.id))).toEqual(decided(da));
    const armedB = decisionOf(armed.body, b.id);
    expect({ ...decided(armedB), prepare: stripIds(armedB.prepare) }).toEqual({ ...decided(db), prepare: stripIds(db.prepare) });
    expect(armed.body.admitted).toBe(1);
    expect(await q(`SELECT submission_id FROM settlement_admissions`)).toEqual([{ submission_id: b.id }]);
  });
});
