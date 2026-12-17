import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4 cutover B6 (R2-5, D4-A): the activation inventory lists EVERY cron's
// executable population with its native authority, completely and by stable
// id; any item the signed cutover record does not name blocks resume. Real SQL
// over the final schema (PGlite).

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

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const activation = () => import("@/lib/cutover/activation");

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
});

/** A signed record naming exactly what the inventory holds now. */
const signed = async () => {
  const { draftRecord, takeInventory } = await activation();
  const draft = draftRecord(await takeInventory());
  for (const entry of Object.values(draft.expected)) entry!.why = "reviewed: meant to run on resume";
  return { ...draft, signedBy: "santi", evidence: "cutover record 2026-12-16" };
};

/** An undispatched refund obligation on a fresh payment of the submission's order. */
async function refundObligation(submissionId: string, orderId: string) {
  const [pay] = await q(
    `INSERT INTO order_payments (order_id, stripe_payment_intent, provenance, evidence)
     VALUES ($1, 'pi_' || gen_random_uuid(), 'portal_checkout', '{"source":"test"}'::jsonb) RETURNING id`,
    [orderId]
  );
  await q(`INSERT INTO payment_refunds (payment_id, order_id, reason, requested_by) VALUES ($1, $2, $3, 'customer')`, [
    pay.id,
    orderId,
    `cancellation:${submissionId}`,
  ]);
  return String(pay.id);
}

describe("activation inventory (D4-A)", () => {
  it("covers every cron in vercel.json, and nothing else", async () => {
    const { POPULATIONS } = await activation();
    const crons = (JSON.parse(readFileSync("vercel.json", "utf8")).crons as Array<{ path: string }>).map((c) => c.path).sort();
    expect(Array.from(new Set(POPULATIONS.map((p) => p.cron))).sort()).toEqual(crons);
    for (const p of POPULATIONS) expect(p.authority.trim()).not.toBe("");
    expect(new Set(POPULATIONS.map((p) => p.id)).size).toBe(POPULATIONS.length);
  });

  it("every writer of executable work is listed by a population, and every population lists some writer's work", async () => {
    const { POPULATIONS, WRITERS } = await activation();
    const ids = new Set(POPULATIONS.map((p) => p.id));
    for (const w of WRITERS) {
      expect(w.listedBy.length).toBeGreaterThan(0);
      for (const p of w.listedBy) expect(ids.has(p)).toBe(true);
    }
    const listed = new Set(WRITERS.flatMap((w) => w.listedBy));
    for (const p of POPULATIONS) expect(listed.has(p.id)).toBe(true);
    // B3–B5's writers are in the registry.
    const tables = WRITERS.map((w) => w.table).join("\n");
    expect(tables).toMatch(/settlement_admissions/);
    expect(tables).toMatch(/provider_identity_conflicts/);
    expect(WRITERS.find((w) => w.table === "ops_alerts")?.writers).toMatch(/evidence-health/);
  });

  it("an empty database passes with an empty signed record", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const inv = await takeInventory();
    expect(inv.populations.every((p) => p.items.length === 0 && p.complete)).toBe(true);
    expect(judgeActivation(inv, { signedBy: "santi", evidence: "e", expected: {} })).toEqual({
      pass: true,
      incomplete: [],
      unexpected: [],
      gone: [],
      ownershipGaps: [],
    });
  });

  it("Rev 4 (A6b = B): a paid-state submission with no bound payment blocks resume, whatever the record names; binding it lets it pass", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const s = await seedSubmission(env.pg);
    // What a residual approval leaves: an accepted legacy submission with no payment decision.
    await q(`UPDATE return_submissions SET provenance = 'legacy', payment_provenance = NULL WHERE id = $1`, [s.id]);
    const inv = await takeInventory();
    expect(inv.ownershipGaps).toEqual([{ postcondition: "j", problem: "paid-state submission with no payment and not free", id: s.id }]);
    const verdict = judgeActivation(inv, await signed());
    expect(verdict.pass).toBe(false);
    expect(verdict.unexpected).toEqual([]);
    expect(verdict.ownershipGaps).toHaveLength(1);
    const { renderActivation } = await activation();
    expect(renderActivation(inv, verdict)).toContain(`(j) paid-state submission with no payment and not free: ${s.id}`);
    // The runbook's residual-payments step binds it (`free` here).
    await q(`UPDATE return_submissions SET payment_provenance = 'free' WHERE id = $1`, [s.id]);
    expect(judgeActivation(await takeInventory(), await signed()).pass).toBe(true);
  });

  it("an approval with NO operation yet is listed (an inventory of operations alone cannot see it) and blocks unless named", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const s = await seedSubmission(env.pg);
    await q(
      `INSERT INTO settlement_approvals (productsorder_id, submission_id, basis, amount_cents, cap_cents, approved_by)
       VALUES ($1, $2, 'unpaid', 100, 100000, 'santi')`,
      [s.lines[0].productsorderId, s.id]
    );
    const inv = await takeInventory();
    const approvals = inv.populations.find((p) => p.id === "approvals-awaiting-admission")!;
    expect(approvals.items).toEqual([s.id]);
    expect(approvals.cron).toBe("/api/cron/settlement-recovery");
    expect(inv.populations.find((p) => p.id === "settlement-operations")!.items).toEqual([]);

    const verdict = judgeActivation(inv, { signedBy: "santi", evidence: "e", expected: {} });
    expect(verdict.pass).toBe(false);
    expect(verdict.unexpected).toContainEqual(expect.objectContaining({ population: "approvals-awaiting-admission", id: s.id }));

    expect(judgeActivation(await takeInventory(), await signed()).pass).toBe(true);
  });

  it("a refund obligation whose submission carries a settlement hold is STILL listed and blocks (a hold controls settlement, not refunds)", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const s = await seedSubmission(env.pg);
    await q(`INSERT INTO settlement_holds (id, submission_id, cause, detail) VALUES (gen_random_uuid(), $1, 'stock-short', '{}'::jsonb)`, [s.id]);
    const payment = await refundObligation(s.id, s.orderId);

    const inv = await takeInventory();
    const refunds = inv.populations.find((p) => p.id === "payment-refunds")!;
    expect(refunds.items).toEqual([payment]);
    const verdict = judgeActivation(inv, { signedBy: "santi", evidence: "e", expected: {} });
    expect(verdict.pass).toBe(false);
    expect(verdict.unexpected).toContainEqual(expect.objectContaining({ population: "payment-refunds", id: payment }));
  });

  it("work created after the record was signed blocks; named work that finished is listed as gone, never blocking", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const s = await seedSubmission(env.pg);
    const first = await refundObligation(s.id, s.orderId);
    const record = await signed();
    expect(record.expected["payment-refunds"]!.ids).toEqual([first]);

    const second = await refundObligation(s.id, s.orderId);
    const late = judgeActivation(await takeInventory(), record);
    expect(late.pass).toBe(false);
    expect(late.unexpected.filter((u) => u.population === "payment-refunds").map((u) => u.id)).toEqual([second]);

    // Both finished (Stripe answered: rejected): they leave their population.
    await q(
      `UPDATE payment_refunds SET state = 'rejected', claim_token = gen_random_uuid(), dispatched_at = now(), outcome_at = now(),
         outcome = '{"reason":"test"}'::jsonb WHERE payment_id IN ($1, $2)`,
      [first, second]
    );
    const after = judgeActivation(await takeInventory(), record);
    expect(after.gone).toContainEqual({ population: "payment-refunds", id: first });
    expect(after.unexpected.filter((u) => u.population === "payment-refunds")).toEqual([]);
  });

  it("a population read up to its limit is INCOMPLETE and blocks", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const s = await seedSubmission(env.pg);
    await refundObligation(s.id, s.orderId);
    await refundObligation(s.id, s.orderId);
    const inv = await takeInventory(2);
    expect(inv.populations.find((p) => p.id === "payment-refunds")!.complete).toBe(false);
    const verdict = judgeActivation(inv, await signed());
    expect(verdict.incomplete).toContain("payment-refunds");
    expect(verdict.pass).toBe(false);
  });

  it("parseCutoverRecord: signed, evidenced, every entry with why and ids, no unknown population", async () => {
    const { parseCutoverRecord } = await activation();
    expect(parseCutoverRecord({ signedBy: "s", evidence: "e", expected: { "payment-refunds": { why: "w", ids: ["x"] } } })).toMatchObject({ ok: true });
    expect(parseCutoverRecord({ signedBy: "", evidence: " ", expected: { nope: { why: "", ids: [""] } } })).toEqual({
      ok: false,
      problems: [
        "signedBy: who signs the record",
        "evidence: what was reviewed",
        "unknown population nope",
        "nope: why these run on resume",
        "nope: ids must be a list of ids",
      ],
    });
  });
});

describe("R1-A12: alert producers' own populations", () => {
  it("every module that queues an alert is classified: the populations it alerts from, or an inbound request", async () => {
    const { ALERT_PRODUCERS, POPULATIONS } = await activation();
    const { execFileSync } = await import("node:child_process");
    const found = execFileSync("/usr/bin/grep", ["-rlE", "enqueueOpsAlerts?\\(|opsAlertStatement\\(", "lib", "app", "--include=*.ts"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .sort();
    expect(found.filter((f) => !(f in ALERT_PRODUCERS))).toEqual([]);
    const ids = new Set(POPULATIONS.map((p) => p.id));
    for (const listed of Object.values(ALERT_PRODUCERS)) if (listed !== "request") for (const p of listed) expect(ids.has(p)).toBe(true);
  });

  it("an open investigation with no outbox row yet, and an asked collection not yet chased, are inventoried — and block an unsigned resume", async () => {
    const { judgeActivation, takeInventory } = await activation();
    const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    const reg = String(s.registrationId);
    const [inv] = await q(
      `INSERT INTO parcel_investigations (subject_key, registration_id, order_id, cause, detail, blocked_since)
       VALUES ('reg:' || $1, $1::uuid, $2, 'stalled_before_receipt', 'x', now()) RETURNING id`,
      [reg, s.orderId]
    );
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 1', amphora_order_id = 'SHP 1' WHERE id = $1`, [reg]);
    const [req] = await q(
      `INSERT INTO collection_requests (id, registration_id, order_id, owner, amphora_return_id, amphora_order_id, members, state, ticket_id, asked_at)
       SELECT gen_random_uuid(), r.id, r.order_id, 'normal', r.amphora_return_id, r.amphora_order_id,
              (SELECT array_agg(m.id ORDER BY m.id) FROM return_shipments m WHERE m.registration_id = r.id AND m.cancelled_at IS NULL),
              'asked', 'order ticket', now()
         FROM parcel_registrations r WHERE r.id = $1 RETURNING id`,
      [reg]
    );
    expect(await q(`SELECT count(*)::int AS n FROM ops_alerts`)).toEqual([{ n: 0 }]);
    const invn = await takeInventory();
    const items = (id: string) => invn.populations.find((p) => p.id === id)!.items;
    expect(items("open-investigations")).toEqual([String(inv.id)]);
    expect(items("collection-chases")).toEqual([String(req.id)]);
    expect(items("receipt-sweep-parcels")).toContain(reg);
    const verdict = judgeActivation(invn, { signedBy: "santi", evidence: "e", expected: {} });
    expect(verdict.pass).toBe(false);
    expect(verdict.unexpected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ population: "open-investigations", id: String(inv.id) }),
        expect.objectContaining({ population: "collection-chases", id: String(req.id) }),
      ])
    );
    // Chased once: the chase leaves its population.
    await q(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ('collection-unconfirmed:' || $1, 's', 'b')`, [reg]);
    expect((await takeInventory()).populations.find((p) => p.id === "collection-chases")!.items).toEqual([]);
  });
});
