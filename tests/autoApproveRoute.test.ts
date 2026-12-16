import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sys } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { planFor, seedSubmission, admissionIdentity } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4-3 §8 (R2-2, R2-5): the auto-approve run on the real SQL — per
// SUBMISSION, least recently checked first, the cap counted in submissions
// newly admitted, every hold typed and every non-wait hold recorded as an
// investigation in the same statement as the rotation stamp. Real: candidate
// selection, the observer write, receipt coverage, stored facts, the gate,
// the investigation writer, and `insertAdmission` (the plan from the seed
// fixture, as settleSubmission would admit it). Mocked: Shopify's return
// statuses, Amphora's by-id read, and the ops alert.
//
// It pays customers with no human in the loop and is PUBLIC (middleware.ts
// matches only /dashboard and /login): CRON_SECRET is the only thing in front
// of it, and it is dry by default.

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
  shopify: {} as Record<string, string>,
  shopifyThrows: false,
  amphoraThrows: false,
  /** Every admission PREPARE (any mode). */
  settleCalls: [] as Array<{ submissionId: string; ids: number[] }>,
  alerts: [] as string[],
}));
// F2 (Codex review 35f2719): only a refreshed observation authorizes, so a
// parcel Amphora has no record of is an investigation. Unless a test sets
// `world.amphora`, Amphora's by-id read AGREES with what is stored (the
// record the stored facts were written from): status, receipt time, carrier
// number and, once counted, the per-SKU count.
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    if (world.amphoraThrows) throw new Error("Amphora 503");
    const explicit = world.amphora.filter((r) => ids.includes(r.id));
    if (world.amphora.length > 0) return explicit;
    const rows = (
      await env.pg.query<any>(
        `SELECT amphora_return_id, status, received_items, received_at, carrier, locator FROM parcel_registrations WHERE amphora_return_id = ANY ($1::text[])`,
        [ids]
      )
    ).rows;
    return rows.map((r) => ({
      id: r.amphora_return_id,
      external_id: "100",
      internal_status: r.status,
      carrier: r.carrier,
      carrier_number: r.locator,
      time_received: r.received_at ? new Date(r.received_at).toISOString() : null,
      time_processed: r.received_items ? "2026-08-17T13:00:00Z" : null,
      items: Object.entries(r.received_items ?? {}).map(([sku, n]) => ({ sku, quantity: String(n), quantity_received: String(n) })),
    }));
  },
}));
vi.mock("@/db/queries", async () => ({
  getReturnStatusesByIds: async (ids: string[]) => {
    if (world.shopifyThrows) throw new Error("HTTP error! status: 503");
    return Object.fromEntries(ids.filter((id) => world.shopify[id]).map((id) => [id, world.shopify[id]]));
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async (subject: string) => void world.alerts.push(subject) }));

const seeded = vi.hoisted(() => new Map<string, any>());
// Admission PREPARE from the seed fixture (as the real prepare would plan
// it); the guarded COMMIT is the real one (insertAdmission and its record).
// Operations are not run (`run` stays pending).
vi.mock("@/lib/settlement/admission", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settlement/admission")>();
  return {
    ...actual,
    prepareAdmission: async (submissionId: string, ids: number[]) => {
      world.settleCalls.push({ submissionId, ids: [...ids] });
      const s = seeded.get(submissionId);
      const plan = planFor({ ...s, lines: s.lines.filter((l: any) => ids.includes(l.productsorderId)) });
      const seenSeq = Number((await env.pg.query<any>(`SELECT admission_seq FROM return_submissions WHERE id = $1`, [submissionId])).rows[0].admission_seq);
      return { kind: "ready", submissionId, orderId: s.orderId, seenSeq, admitted: [...ids], rows: [...ids], reservedOnly: [], ops: plan.ops, reverseFulfillment: plan.reverseFulfillment };
    },
  };
});
vi.mock("@/lib/settlement/run", () => ({ run: async () => ({ status: "pending" }) }));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const RETURN = "gid://shopify/Return/1";

/** An accepted submission whose parcel the warehouse received and counted long ago. */
async function received(orderId: string, pos: number[], parcel: Record<string, unknown> = {}) {
  const s = await seedSubmission(env.pg, { orderId, lines: pos.map((n) => line(n)), parcel: { received: "all", ...parcel } as any });
  seeded.set(s.id, s);
  await q(`UPDATE parcel_registrations SET received_at = '2026-08-17T12:56:05Z' WHERE id = $1`, [s.registrationId]);
  return s;
}

async function call(path = "/api/cron/auto-approve") {
  const { GET } = await import("@/app/api/cron/auto-approve/route");
  const res = await GET(new Request(`https://example.com${path}`, { headers: { authorization: "Bearer s3cret" } }));
  return { status: res.status, body: await res.json() };
}
const heldOf = (body: any, submissionId: string) => body.held.filter((h: any) => h.submission === submissionId);
const investigations = () =>
  q(`SELECT subject_key, cause, blocked_since FROM parcel_investigations WHERE resolved_at IS NULL ORDER BY subject_key, cause`);
const checkedAt = async (id: string) => (await q(`SELECT last_settle_check_at FROM return_submissions WHERE id = $1`, [id]))[0].last_settle_check_at;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  seeded.clear();
  world.amphora = [];
  world.shopify = { [RETURN]: "OPEN" };
  world.shopifyThrows = false;
  world.amphoraThrows = false;
  world.settleCalls = [];
  world.alerts = [];
  process.env.CRON_SECRET = "s3cret";
  process.env.AUTO_APPROVE_ENABLED = "true";
  delete process.env.AUTO_APPROVE_MAX_PER_RUN;
  delete process.env.AUTO_APPROVE_GRACE_DAYS;
});

describe("auto-approve — authorisation", () => {
  const GET = async (headers: Record<string, string>) =>
    (await import("@/app/api/cron/auto-approve/route")).GET(new Request("https://example.com/api/cron/auto-approve", { headers }));

  it("401s when no secret is configured, rather than running open", async () => {
    delete process.env.CRON_SECRET;
    expect((await GET({ authorization: "Bearer undefined" })).status).toBe(401);
  });

  it("401s on a wrong bearer, and when the header is missing", async () => {
    expect((await GET({ authorization: "Bearer nope" })).status).toBe(401);
    expect((await GET({})).status).toBe(401);
  });
});

describe("auto-approve — per submission", () => {
  it("admits an eligible submission's lines in one settlement, and stamps the check", async () => {
    const a = await received("100", [1, 2]);
    const run = await call();
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ scanned: 1, admitted: 1, held: [], capped: false, dry: false });
    expect(world.settleCalls).toEqual([{ submissionId: a.id, ids: [1, 2] }]);
    expect(await checkedAt(a.id)).not.toBeNull();
    // Admitted: an operation now covers every line, so it is recovery's, not a candidate.
    expect((await call()).body.scanned).toBe(0);
  });

  it("two submissions of one order are two units, each in its own parcel", async () => {
    const a = await received("100", [1]);
    const b = await received("100", [2]);
    const run = await call();
    expect(run.body.admitted).toBe(2);
    expect(world.settleCalls.map((c) => c.submissionId).sort()).toEqual([a.id, b.id].sort());
  });

  it("a partially admitted submission: its remaining line is admitted normally (residual included)", async () => {
    const a = await received("100", [1, 2]);
    // Line 1 was admitted on an earlier run; line 2 not yet.
    const plan = planFor({ ...a, lines: a.lines.filter((l: any) => l.productsorderId === 1) });
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    expect((await insertAdmission(sys, { ...admissionIdentity(), submissionId: a.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment })).admitted).toBe(true);

    const run = await call();
    expect(run.body.admitted).toBe(1);
    expect(world.settleCalls).toEqual([{ submissionId: a.id, ids: [2] }]);
  });

  it("the cap counts submissions newly admitted — not rows, and not held submissions", async () => {
    process.env.AUTO_APPROVE_MAX_PER_RUN = "2";
    // One order, four submissions (the unit is the submission, never the order).
    const held = await received("100", [9]);
    await q(`UPDATE registration_links SET shopify_return_id = 'gid://shopify/Return/9' WHERE submission_id = $1`, [held.id]);
    await received("100", [1, 2]);
    await received("100", [3, 4]);
    await received("100", [5, 6]);
    // The held one is looked at first (never checked); the rest were checked before.
    await q(`UPDATE return_submissions SET last_settle_check_at = now() - interval '1 day' WHERE id <> $1`, [held.id]);

    const run = await call();
    expect(run.body.admitted).toBe(2);
    expect(run.body.capped).toBe(true);
    expect(world.settleCalls.flatMap((c) => c.ids)).toHaveLength(4);
    expect(heldOf(run.body, held.id)).toHaveLength(1);
  });

  it("rotation: candidates are taken least recently checked first, never-checked first", async () => {
    const a = await received("100", [1]);
    const b = await received("101", [2]);
    world.shopify = {}; // every return unreadable: both held, both stamped
    await call();
    const [ta, tb] = [await checkedAt(a.id), await checkedAt(b.id)];
    expect(ta).not.toBeNull();
    expect(tb).not.toBeNull();
    await q(`UPDATE return_submissions SET last_settle_check_at = now() - interval '1 hour' WHERE id = $1`, [b.id]);
    const c = await received("102", [3]);

    const { settlementCandidates } = await import("@/lib/settlement/ledger");
    expect((await settlementCandidates()).map((x) => x.submissionId)).toEqual([c.id, b.id, a.id]);
  });
});

describe("auto-approve — every non-wait hold is an investigation, in the statement that stamps the check", () => {
  it("a Shopify return that cannot be read is the submission's investigation (reg:<id>:sub:<id>)", async () => {
    const a = await received("100", [1]);
    world.shopify = {};
    const run = await call();
    expect(heldOf(run.body, a.id)).toEqual([
      { order: "#100", submission: a.id, reason: `unreadable_shopify_read:${RETURN}`, kind: "investigate" },
    ]);
    expect(await investigations()).toEqual([
      { subject_key: `reg:${a.registrationId}:sub:${a.id}`, cause: "unreadable_shopify_read", blocked_since: expect.any(Date) },
    ]);
    expect(world.settleCalls).toEqual([]);
    // Re-observed next run: the same record, blocked_since unmoved.
    const first = (await investigations())[0].blocked_since;
    await call();
    expect((await investigations()).map((i: any) => i.blocked_since)).toEqual([first]);
  });

  it("a CLOSED Shopify return on an unadmitted payable line: closed_in_shopify_with_payable_lines, nothing admitted", async () => {
    const a = await received("100", [1]);
    world.shopify = { [RETURN]: "CLOSED" };
    await call();
    expect((await investigations()).map((i: any) => [i.subject_key, i.cause])).toEqual([
      [`reg:${a.registrationId}:sub:${a.id}`, "closed_in_shopify_with_payable_lines"],
    ]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("R10: approved money-only, reservation held, Shopify CLOSED, no operation yet → admitted", async () => {
    const a = await received("100", [1]);
    world.shopify = { [RETURN]: "CLOSED" };
    await q(`INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
             VALUES (1, $1, 'unpaid', 5000, 5000, 'santi')`, [a.id]);
    await q(`INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by)
             VALUES (1, $1, '100', 'SKU-1', 1, 'allocation', 'santi')`, [a.registrationId]);
    const run = await call();
    expect(run.body.admitted).toBe(1);
    expect(world.settleCalls).toEqual([{ submissionId: a.id, ids: [1] }]);
    expect(await investigations()).toEqual([]);
  });

  it("a wait (inside the grace period) records nothing but the check", async () => {
    const a = await received("100", [1]);
    await q(`UPDATE parcel_registrations SET received_at = now() WHERE id = $1`, [a.registrationId]);
    const run = await call();
    expect(heldOf(run.body, a.id)).toEqual([{ order: "#100", submission: a.id, reason: "within-grace", kind: "wait" }]);
    expect(await investigations()).toEqual([]);
    expect(await checkedAt(a.id)).not.toBeNull();
  });

  it(`stalled-before-receipt: dispatched (a label) 10 days ago, still not at the warehouse → the parcel's investigation, anchored at the label`, async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    seeded.set(a.id, a);
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, registration_id, created_at)
             VALUES ('100', 'PQ1', 'x', $1, now() - interval '10 days 1 minute')`, [a.registrationId]);
    const run = await call();
    expect(heldOf(run.body, a.id)[0]).toMatchObject({ kind: "investigate" });
    const [inv] = await investigations();
    expect(inv).toMatchObject({ subject_key: `reg:${a.registrationId}`, cause: "stalled_before_receipt" });
    const [label] = await q(`SELECT created_at FROM return_labels`);
    expect(inv.blocked_since.toISOString()).toBe(label.created_at.toISOString());
  });

  it("dispatched 9 days ago: a wait, no investigation", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
    seeded.set(a.id, a);
    await q(`INSERT INTO return_labels (order_id, tracking_number, pdf_base64, registration_id, created_at)
             VALUES ('100', 'PQ1', 'x', $1, now() - interval '9 days')`, [a.registrationId]);
    const run = await call();
    expect(heldOf(run.body, a.id)[0]).toMatchObject({ kind: "wait" });
    expect(await investigations()).toEqual([]);
  });

  it("D2: AMPHORA lane, create confirmed 49 h ago, no carrier → no_carrier_assigned anchored at the create", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    seeded.set(a.id, a);
    const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [a.id]);
    const [e] = await q(
      `INSERT INTO shipment_effects (shipment_id, kind, command_key, state, claim_token, dispatched_at, request, outcome_at)
       VALUES ($1, 'amphora_create', 'create', 'confirmed', gen_random_uuid(), now() - interval '50 hours', '{}'::jsonb,
               now() - interval '49 hours') RETURNING outcome_at`,
      [sh.id]
    );
    await call();
    const [inv] = await investigations();
    expect(inv).toMatchObject({ subject_key: `reg:${a.registrationId}`, cause: "no_carrier_assigned" });
    expect(inv.blocked_since.toISOString()).toBe(e.outcome_at.toISOString());
  });
});

describe("auto-approve — dry by default, and a dry run writes nothing", () => {
  for (const value of [undefined, "", "TRUE", "1", "yes"]) {
    it(`is DRY when AUTO_APPROVE_ENABLED is ${JSON.stringify(value)}`, async () => {
      if (value === undefined) delete process.env.AUTO_APPROVE_ENABLED;
      else process.env.AUTO_APPROVE_ENABLED = value;
      await received("100", [1]);
      const run = await call();
      expect(run.body).toMatchObject({ mode: "unarmed", dry: true, admitted: 1 });
      // Prepared (a read), never committed.
      expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 0 }]);
      expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
    });
  }

  it("is DRY on ?dry=1 even when armed; no stamp, no investigation, no operation", async () => {
    const a = await received("100", [1]);
    const b = await received("101", [2]);
    await q(`UPDATE registration_links SET shopify_return_id = 'gid://shopify/Return/9' WHERE submission_id = $1`, [b.id]);
    const run = await call("/api/cron/auto-approve?dry=1");
    expect(run.body).toMatchObject({ mode: "manual-dry", dry: true });
    expect(heldOf(run.body, b.id)).toHaveLength(1);
    expect(world.settleCalls).toEqual([{ submissionId: a.id, ids: [1] }]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_admissions`)).toEqual([{ n: 0 }]);
    expect(await checkedAt(a.id)).toBeNull();
    expect(await checkedAt(b.id)).toBeNull();
    expect(await investigations()).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM settlement_operations`)).toEqual([{ n: 0 }]);
  });

  it("keeps the defaults when AUTO_APPROVE_GRACE_DAYS / AUTO_APPROVE_MAX_PER_RUN are blank", async () => {
    process.env.AUTO_APPROVE_GRACE_DAYS = "";
    process.env.AUTO_APPROVE_MAX_PER_RUN = "";
    const a = await received("100", [1]);
    await q(`UPDATE parcel_registrations SET received_at = now() - interval '1 minute' WHERE id = $1`, [a.registrationId]);
    const run = await call();
    expect(heldOf(run.body, a.id)[0].reason).toBe("within-grace");
  });
});

describe("auto-approve — refusals", () => {
  it("a Shopify status read that fails refuses the run: 502, nothing stamped", async () => {
    const a = await received("100", [1]);
    world.shopifyThrows = true;
    const run = await call();
    expect(run.status).toBe(502);
    expect(await checkedAt(a.id)).toBeNull();
    expect(world.settleCalls).toEqual([]);
  });

  it("D9: a refused run is not silent — one outbox alert per UTC day, queued before the 502", async () => {
    await received("100", [1]);
    world.shopifyThrows = true;
    const day = new Date().toISOString().slice(0, 10);
    expect((await call()).status).toBe(502);
    expect((await call()).status).toBe(502);
    const alerts = await q(`SELECT dedupe_key, subject FROM ops_alerts WHERE dedupe_key LIKE 'auto-approve-refused:%'`);
    expect(alerts).toEqual([
      { dedupe_key: `auto-approve-refused:${day}`, subject: `[returns] AUTO-APPROVE REFUSED ITS RUN — Shopify unreadable (${day} UTC)` },
    ]);
  });

  it("D9: an Amphora read that fails for every parcel refuses the run the same way", async () => {
    await received("100", [1]);
    world.amphoraThrows = true;
    const day = new Date().toISOString().slice(0, 10);
    expect((await call()).status).toBe(502);
    expect(await q(`SELECT dedupe_key FROM ops_alerts WHERE dedupe_key LIKE 'auto-approve-refused:%'`)).toEqual([
      { dedupe_key: `auto-approve-refused:${day}` },
    ]);
    expect(world.settleCalls).toEqual([]);
  });
});
