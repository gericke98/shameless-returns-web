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

// Plan 2026-12-23-f4-pickup-integration.md §5.5 (sections 3B/3C): the pickup
// cron's seven populations, by stable id, bounded by what an executor can
// still reach — never by a retention window or a row cutoff. Fixed clock:
// 12:00 Madrid on 23 Dec 2026; one Madrid date for the whole read.
describe("pickup populations (P1–P7)", () => {
  const NOW = new Date("2026-12-23T11:00:00Z");
  const TODAY = "2026-12-23";
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const take = async (limit?: number) => {
    const { INVENTORY_LIMIT, POPULATIONS, takeInventory } = await activation();
    return takeInventory(limit ?? INVENTORY_LIMIT, POPULATIONS, NOW);
  };
  const items = (inv: { populations: Array<{ id: string; items: string[] }> }, id: string) => inv.populations.find((p) => p.id === id)!.items;
  const PICKUP = [
    "pickup-authorities", "pickup-live-orders", "pickup-reader-runs", "pickup-reader-items",
    "pickup-notice-proposals", "pickup-dispatched-attempts", "pickup-open-reviews",
  ];
  const pickupItems = (inv: { populations: Array<{ id: string; items: string[] }> }) =>
    Object.fromEntries(PICKUP.map((id) => [id, items(inv, id)]).filter(([, v]) => (v as string[]).length > 0));
  const signedFrom = async (inv: Awaited<ReturnType<typeof take>>) => {
    const { draftRecord } = await activation();
    const draft = draftRecord(inv);
    for (const entry of Object.values(draft.expected)) entry!.why = "reviewed";
    return { ...draft, signedBy: "santi", evidence: "e" };
  };
  const order = (id: string, o: { stage?: string; shopify?: string | null; name?: string | null; carrier?: string; url?: string } = {}) =>
    q(
      `INSERT INTO outbound_orders (amphora_order_id, shopify_order_id, order_name, carrier, carrier_url, stage, shipped_at)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-12-20T10:00:00Z')`,
      [id, o.shopify === undefined ? id.replace(/\D/g, "") || "1" : o.shopify, o.name === undefined ? `#${id}` : o.name, o.carrier ?? "GLS",
       o.url ?? `https://gls/e/${id.replace(/\D/g, "")}/x`, o.stage ?? "open"]
    );
  const run = async (n: number, date: string, reader: string | null = null) => {
    await q(`INSERT INTO reader_runs (id, madrid_date, reader_id, started_at) VALUES ($1, $2::date, $3, CASE WHEN $3::text IS NULL THEN NULL ELSE now() END)`, [uuid(n), date, reader]);
    return uuid(n);
  };
  const item = (runId: string, orderId: string, outcome = "pending") =>
    q(`INSERT INTO reader_run_items (run_id, amphora_order_id, carrier, carrier_url, outcome) VALUES ($1, $2, 'GLS', 'https://gls/x', $3)`, [runId, orderId, outcome]);
  const entitlement = async (n: number, orderId: string, purpose = "first", state = "open") => {
    await q(`INSERT INTO pickup_entitlements (id, amphora_order_id, purpose, state) VALUES ($1, $2, $3, $4)`, [uuid(n), orderId, purpose, state]);
    return uuid(n);
  };
  const proposal = async (n: number, ent: string, state: string, extra: { leaseUntil?: string; dispatchedAt?: string } = {}) => {
    await q(
      `INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash, carrier_url, send_on, state,
         lease_until, dispatched_at)
       VALUES ($1, $2, 1, 'c@example.com', 'es', '{}'::jsonb, 'h', 'https://gls/x', $3::date, $4, $5::timestamptz, $6::timestamptz)`,
      [uuid(n), ent, TODAY, state, extra.leaseUntil ?? null, extra.dispatchedAt ?? null]
    );
    return uuid(n);
  };
  const attempt = async (n: number, proposalId: string, dispatchedAt: string | null, outcome: string | null) => {
    await q(`INSERT INTO pickup_attempts (id, proposal_id, owner, lease_gen, dispatched_at, outcome) VALUES ($1, $2, $3, $4, $5::timestamptz, $6)`, [
      uuid(n), proposalId, uuid(9999), n, dispatchedAt, outcome,
    ]);
    return uuid(n);
  };
  const review = async (n: number, orderId: string, reason: string) => {
    await q(`INSERT INTO parcel_reviews (id, amphora_order_id, reason) VALUES ($1, $2, $3)`, [uuid(n), orderId, reason]);
    return uuid(n);
  };

  it("1. an empty database passes: every pickup population read, complete and empty", async () => {
    const { judgeActivation } = await activation();
    const inv = await take();
    expect(inv.madridDate).toBe(TODAY);
    for (const id of PICKUP) {
      const p = inv.populations.find((x) => x.id === id)!;
      expect(p).toMatchObject({ cron: "/api/cron/pickup", items: [], complete: true });
    }
    expect(judgeActivation(inv, { signedBy: "santi", evidence: "e", expected: {} }).pass).toBe(true);
  });

  it("2. the policy alone blocks an unsigned resume", async () => {
    const { judgeActivation } = await activation();
    await q(`INSERT INTO pickup_policy (id, open_from, set_by) VALUES (1, '2026-12-21T00:00:00Z', 'santi')`);
    const inv = await take();
    expect(pickupItems(inv)).toEqual({ "pickup-authorities": ["policy:1"] });
    const verdict = judgeActivation(inv, { signedBy: "santi", evidence: "e", expected: {} });
    expect(verdict.pass).toBe(false);
    expect(verdict.unexpected).toEqual([expect.objectContaining({ population: "pickup-authorities", id: "policy:1" })]);
    expect(judgeActivation(inv, await signedFrom(inv)).pass).toBe(true);
  });

  it("3. revoking and regranting the standing approval replaces the grant's identity", async () => {
    const { judgeActivation } = await activation();
    await q(`INSERT INTO pickup_policy (id, open_from, set_by) VALUES (1, '2026-12-21T00:00:00Z', 'santi')`);
    await q(`INSERT INTO pickup_standing_approvals (id, granted_by) VALUES ($1, 'santi')`, [uuid(1)]);
    const before = await take();
    expect(items(before, "pickup-authorities")).toEqual([`grant:${uuid(1)}`, "policy:1"]);
    const record = await signedFrom(before);
    await q(`UPDATE pickup_standing_approvals SET revoked_by = 'santi', revoked_at = now() WHERE id = $1`, [uuid(1)]);
    await q(`INSERT INTO pickup_standing_approvals (id, granted_by) VALUES ($1, 'santi')`, [uuid(2)]);
    const after = await take();
    expect(items(after, "pickup-authorities")).toEqual([`grant:${uuid(2)}`, "policy:1"]);
    const verdict = judgeActivation(after, record);
    expect(verdict.unexpected).toEqual([expect.objectContaining({ population: "pickup-authorities", id: `grant:${uuid(2)}` })]);
    expect(verdict.gone).toEqual([{ population: "pickup-authorities", id: `grant:${uuid(1)}` }]);
  });

  it("4. an unshipped order and an open manual order with no Shopify order are covered; closed and review orders are not live", async () => {
    await order("SHP 1", { stage: "unshipped", carrier: undefined });
    await order("CHN 2", { shopify: null, carrier: "DHL", url: "https://dhl/2" });
    await order("SHP 3", { stage: "closed" });
    await order("SHP 4", { stage: "review" });
    expect(items(await take(), "pickup-live-orders")).toEqual(["CHN 2", "SHP 1"]);
  });

  it("5. a potential first notice and a future reminder are covered with no proposal (the live order covers both purposes)", async () => {
    await order("SHP 10");
    const r = await run(1, TODAY, "mac");
    await item(r, "SHP 10", "observed");
    await q(`INSERT INTO parcel_observations (id, amphora_order_id, run_id, carrier, payload, payload_hash) VALUES ($1, 'SHP 10', $2, 'GLS', '{}', 'h')`, [uuid(2), r]);
    await q(
      `INSERT INTO parcel_state (amphora_order_id, reading, evidence_hash, observed_on, observation_id)
       VALUES ('SHP 10', '{"kind":"at_point","deadline":"2026-12-30"}', 'h', $1::date, $2)`,
      [TODAY, uuid(2)]
    );
    // A second order whose first notice was accepted earlier; its reminder is due on a later day.
    await order("SHP 11");
    const spent = await entitlement(3, "SHP 11", "first", "spent");
    await proposal(4, spent, "accepted", { dispatchedAt: "2026-12-21T10:00:00Z" });
    const inv = await take();
    expect(items(inv, "pickup-live-orders")).toEqual(["SHP 10", "SHP 11"]);
    expect(items(inv, "pickup-notice-proposals")).toEqual([]);
  });

  it("6. proposed, approved, unexpired claimed and dispatched versions are each covered, whatever PICKUP_EMAILS_ENABLED says", async () => {
    vi.stubEnv("PICKUP_EMAILS_ENABLED", "false");
    try {
      const versions: string[] = [];
      for (const [n, state] of [[1, "proposed"], [2, "approved"], [3, "claimed"], [4, "dispatched"], [5, "accepted"], [6, "superseded"]] as const) {
        await order(`SHP ${n}`);
        const ent = await entitlement(100 + n, `SHP ${n}`);
        versions.push(
          await proposal(200 + n, ent, state, {
            leaseUntil: state === "claimed" ? "2026-12-23T11:02:00Z" : undefined,
            dispatchedAt: state === "dispatched" || state === "accepted" ? "2026-12-23T10:00:00Z" : undefined,
          })
        );
      }
      expect(items(await take(), "pickup-notice-proposals")).toEqual(versions.slice(0, 4));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("7. a zero-item run today and the earlier catch-up run are covered", async () => {
    const earlier = await run(1, "2026-12-20");
    await order("SHP 1");
    await item(earlier, "SHP 1");
    const today = await run(2, TODAY);
    const inv = await take();
    expect(items(inv, "pickup-reader-runs")).toEqual([earlier, today]);
    expect(items(inv, "pickup-reader-items")).toEqual([`${earlier}:SHP 1`]);
  });

  it("8. an older run bound to the reader keeps its pending assignment covered", async () => {
    await order("SHP 1");
    await order("SHP 2");
    const old = await run(1, "2026-12-10", "mac");
    await item(old, "SHP 1", "pending");
    await item(old, "SHP 2", "observed");
    const yesterday = await run(2, "2026-12-22", "mac");
    const today = await run(3, TODAY);
    const inv = await take();
    expect(items(inv, "pickup-reader-runs")).toEqual([old, yesterday, today]);
    expect(items(inv, "pickup-reader-items")).toEqual([`${old}:SHP 1`]);
  });

  it("9. a historical run falls out once nothing can act on it: answered, or never bound and no longer selectable", async () => {
    await order("SHP 1");
    const answered = await run(1, "2026-12-10", "mac");
    await item(answered, "SHP 1", "observed");
    const unbound = await run(2, "2026-12-11");
    await item(unbound, "SHP 1", "pending");
    const yesterday = await run(3, "2026-12-22", "mac");
    await item(yesterday, "SHP 1", "failed");
    const today = await run(4, TODAY, "mac");
    await item(today, "SHP 1", "observed");
    const inv = await take();
    expect(items(inv, "pickup-reader-runs")).toEqual([yesterday, today]);
    // Today's outcomes count for coverage and the digest; yesterday's answered item has no role left.
    expect(items(inv, "pickup-reader-items")).toEqual([`${today}:SHP 1`]);
  });

  it("10. an attempt completed today stays covered until the evening digest's marker is queued", async () => {
    await order("SHP 1");
    const ent = await entitlement(1, "SHP 1", "first", "spent");
    const p = await proposal(2, ent, "accepted", { dispatchedAt: "2026-12-23T10:00:00Z" });
    const a = await attempt(3, p, "2026-12-23T10:00:00Z", "accepted");
    // Dispatched yesterday (Madrid), accepted: no executor reports it any more.
    const ent2 = await entitlement(4, "SHP 1", "reminder", "spent");
    const p2 = await proposal(5, ent2, "accepted", { dispatchedAt: "2026-12-22T19:00:00Z" });
    await attempt(6, p2, "2026-12-22T19:00:00Z", "accepted");
    expect(items(await take(), "pickup-dispatched-attempts")).toEqual([a]);
    expect(items(await take(), "pickup-notice-proposals")).toEqual([]);
    await q(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ($1, 's', 'b')`, [`pickup-sent:${TODAY}`]);
    const inv = await take();
    expect(items(inv, "pickup-dispatched-attempts")).toEqual([]);
    // The queued digest is its own pending delivery.
    expect(items(inv, "queued-communications")).toHaveLength(1);
  });

  it("11. an older dispatch with no outcome stays covered at any age", async () => {
    await order("SHP 1");
    const ent = await entitlement(1, "SHP 1");
    const p = await proposal(2, ent, "dispatched", { dispatchedAt: "2026-12-01T10:00:00Z" });
    const a = await attempt(3, p, "2026-12-01T10:00:00Z", null);
    const inv = await take();
    expect(items(inv, "pickup-dispatched-attempts")).toEqual([a]);
    expect(items(inv, "pickup-notice-proposals")).toEqual([p]);
  });

  it("12. more than 5,000 historical rows no executor can reach do not obstruct a complete inventory", async () => {
    await q(`INSERT INTO outbound_orders (amphora_order_id, stage) SELECT 'SHP ' || g, 'closed' FROM generate_series(1, 5001) g`);
    const old = await run(1, "2026-11-01", "mac");
    await q(`INSERT INTO reader_run_items (run_id, amphora_order_id, carrier, carrier_url, outcome)
             SELECT $1, 'SHP ' || g, 'GLS', 'u', 'observed' FROM generate_series(1, 5001) g`, [old]);
    await q(`INSERT INTO pickup_entitlements (id, amphora_order_id, purpose, state) SELECT gen_random_uuid(), 'SHP ' || g, 'first', 'spent' FROM generate_series(1, 5001) g`);
    await q(`INSERT INTO pickup_proposals (id, entitlement_id, evidence_version, recipient, locale, content, content_hash, carrier_url, send_on, state, dispatched_at)
             SELECT gen_random_uuid(), e.id, 1, 'c@x', 'es', '{}', 'h', 'u', '2026-11-01', 'accepted', '2026-11-01T10:00:00Z' FROM pickup_entitlements e`);
    await q(`INSERT INTO pickup_attempts (id, proposal_id, owner, lease_gen, dispatched_at, outcome)
             SELECT gen_random_uuid(), p.id, gen_random_uuid(), 1, '2026-11-01T10:00:00Z', 'accepted' FROM pickup_proposals p`);
    await q(`INSERT INTO parcel_reviews (id, amphora_order_id, reason, resolved_at, reviewer, disposition, evidence)
             SELECT gen_random_uuid(), 'SHP ' || g, 'open_over_30_days', now(), 'santi', 'collected', 'e' FROM generate_series(1, 5001) g`);
    await run(2, TODAY);
    await run(3, "2026-12-22", "mac"); // the catch-up run now: the November run has no role left
    const inv = await take();
    for (const id of PICKUP) expect(inv.populations.find((p) => p.id === id)!.complete).toBe(true);
    expect(pickupItems(inv)).toEqual({ "pickup-reader-runs": [uuid(2), uuid(3)] });
  }, 60_000);

  it("13. exactly 5,000 genuinely executable distinct items block as incomplete", async () => {
    const { judgeActivation } = await activation();
    await q(`INSERT INTO outbound_orders (amphora_order_id, stage) SELECT 'SHP ' || g, 'unshipped' FROM generate_series(1, 5000) g`);
    const inv = await take();
    const live = inv.populations.find((p) => p.id === "pickup-live-orders")!;
    expect(live.items).toHaveLength(5000);
    expect(live.complete).toBe(false);
    const verdict = judgeActivation(inv, await signedFrom(inv));
    expect(verdict.incomplete).toEqual(["pickup-live-orders"]);
    expect(verdict.pass).toBe(false);
  }, 60_000);

  it("14. work created after signing blocks; work that finished becomes gone", async () => {
    const { judgeActivation } = await activation();
    await order("SHP 1");
    const first = await review(1, "SHP 1", "unknown_carrier_state");
    const record = await signedFrom(await take());
    const second = await review(2, "SHP 1", "no_recipient");
    const late = judgeActivation(await take(), record);
    expect(late.unexpected).toEqual([expect.objectContaining({ population: "pickup-open-reviews", id: second })]);
    await q(`UPDATE parcel_reviews SET resolved_at = now(), reviewer = 'santi', disposition = 'no_action', evidence = 'e' WHERE id = $1`, [first]);
    const after = judgeActivation(await take(), record);
    expect(after.gone).toEqual([{ population: "pickup-open-reviews", id: first }]);
    expect(after.unexpected.map((u) => u.id)).toEqual([second]);
  });

  it("15. duplicate and null order names keep distinct identities", async () => {
    await order("SHP 1", { name: "#1001" });
    await order("API 1-REP", { name: "#1001", shopify: null });
    await order("CHN 9", { name: null, shopify: null });
    const r = await run(1, TODAY, "mac");
    for (const o of ["SHP 1", "API 1-REP", "CHN 9"]) await item(r, o);
    const inv = await take();
    expect(items(inv, "pickup-live-orders")).toEqual(["API 1-REP", "CHN 9", "SHP 1"]);
    expect(items(inv, "pickup-reader-items")).toEqual([`${r}:API 1-REP`, `${r}:CHN 9`, `${r}:SHP 1`]);
  });

  it("§5.7 (D2): revocation removes the grant from the signed inventory, while the version it approved stays an unsigned blocker", async () => {
    const { judgeActivation } = await activation();
    await q(`INSERT INTO pickup_policy (id, open_from, set_by) VALUES (1, '2026-12-21T00:00:00Z', 'santi')`);
    await q(`INSERT INTO pickup_standing_approvals (id, granted_by) VALUES ($1, 'santi')`, [uuid(1)]);
    await order("SHP 1");
    const ent = await entitlement(2, "SHP 1");
    const approved = await proposal(3, ent, "approved");
    await q(`UPDATE pickup_proposals SET standing_approval_id = $1, approved_at = now() WHERE id = $2`, [uuid(1), approved]);
    // The person signs the policy, the grant and the live order, NOT the approved version (it is unwanted).
    const record = {
      signedBy: "santi",
      evidence: "e",
      expected: {
        "pickup-authorities": { why: "go-live", ids: ["policy:1", `grant:${uuid(1)}`] },
        "pickup-live-orders": { why: "read on", ids: ["SHP 1"] },
      },
    };
    const blocked = judgeActivation(await take(), record);
    expect(blocked.unexpected).toEqual([expect.objectContaining({ population: "pickup-notice-proposals", id: approved })]);
    // Revoking the standing approval (prospective): the grant leaves, the approved version does not.
    await q(`UPDATE pickup_standing_approvals SET revoked_by = 'santi', revoked_at = now() WHERE id = $1`, [uuid(1)]);
    const inv = await take();
    expect(items(inv, "pickup-authorities")).toEqual(["policy:1"]);
    expect(items(inv, "pickup-notice-proposals")).toEqual([approved]);
    expect(await q(`SELECT state, standing_approval_id::text AS sa FROM pickup_proposals`)).toEqual([{ state: "approved", sa: uuid(1) }]);
    const after = judgeActivation(inv, record);
    expect(after.gone).toEqual([{ population: "pickup-authorities", id: `grant:${uuid(1)}` }]);
    expect(after.unexpected).toEqual([expect.objectContaining({ population: "pickup-notice-proposals", id: approved })]);
    expect(after.pass).toBe(false);
  });

  // §5.6: each communication the pickup cron produces is owned by a source
  // population BEFORE anything is queued (zero outbox rows); once queued, its
  // pending delivery is covered by queued-communications on its own.
  describe("its communications' sources (§5.6)", () => {
    const ROUTE = "app/api/cron/pickup/route.ts";
    const policy = () => q(`INSERT INTO pickup_policy (id, open_from, set_by) VALUES (1, '2026-12-21T00:00:00Z', 'santi')`);
    const cases: Array<[string, () => Promise<unknown>, string, string[]]> = [
      ["discovery unreadable, and the missing daily run", policy, `evidence-incomplete:pickup:amphora-orders-discovery:unreadable:${TODAY}`, ["pickup-authorities"]],
      ["reread unreadable or missing ids", () => order("SHP 1", { stage: "unshipped" }), `pickup-reread-missing:${TODAY}`, ["pickup-live-orders"]],
      ["incomplete coverage", async () => {
        await order("SHP 1");
        await item(await run(1, TODAY, "mac"), "SHP 1", "pending");
      }, `pickup-coverage:${uuid(1)}`, ["pickup-live-orders", "pickup-reader-runs", "pickup-reader-items"]],
      ["the morning digest of a complete run", async () => {
        await order("SHP 1", { stage: "review" });
        await item(await run(1, TODAY, "mac"), "SHP 1", "observed");
        await review(2, "SHP 1", "carrier_reference_changed");
      }, `pickup:${uuid(1)}`, ["pickup-reader-runs", "pickup-reader-items", "pickup-open-reviews"]],
      ["the evening digest", async () => {
        await order("SHP 1", { stage: "closed" });
        const ent = await entitlement(1, "SHP 1", "first", "spent");
        await attempt(3, await proposal(2, ent, "accepted", { dispatchedAt: "2026-12-23T10:00:00Z" }), "2026-12-23T10:00:00Z", "accepted");
      }, `pickup-sent:${TODAY}`, ["pickup-dispatched-attempts"]],
      ["a step that failed (abandoned-dispatch settlement)", async () => {
        await order("SHP 1", { stage: "closed" });
        const ent = await entitlement(1, "SHP 1");
        await attempt(3, await proposal(2, ent, "dispatched", { dispatchedAt: "2026-12-20T10:00:00Z" }), "2026-12-20T10:00:00Z", null);
      }, `pickup-step-failed:abandoned:${TODAY}`, ["pickup-notice-proposals", "pickup-dispatched-attempts"]],
    ];

    it.each(cases)("%s: its source blocks an unsigned resume with no outbox row; queued, its delivery is covered on its own", async (_l, seed, key, sources) => {
      const { ALERT_PRODUCERS, judgeActivation } = await activation();
      await seed();
      expect(await q(`SELECT count(*)::int AS n FROM ops_alerts`)).toEqual([{ n: 0 }]);
      const before = judgeActivation(await take(), { signedBy: "santi", evidence: "e", expected: {} });
      expect(before.pass).toBe(false);
      expect(Array.from(new Set(before.unexpected.map((u) => u.population))).sort()).toEqual([...sources].sort());
      for (const p of sources) expect(ALERT_PRODUCERS[ROUTE]).toContain(p);
      // Queued (pending delivery): the outbox row is listed by its own population.
      const [row] = await q(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ($1, 's', 'b') RETURNING id`, [key]);
      const queued = await take();
      expect(items(queued, "queued-communications")).toEqual([String(row.id)]);
      expect(judgeActivation(queued, { signedBy: "santi", evidence: "e", expected: {} }).unexpected).toContainEqual(
        expect.objectContaining({ population: "queued-communications", id: String(row.id) })
      );
      // Accepted: it leaves the outbox population; its marker stays.
      await q(`UPDATE ops_alerts SET accepted_at = now() WHERE id = $1`, [row.id]);
      expect(items(await take(), "queued-communications")).toEqual([]);
    });

    it("the evening digest's marker is per Madrid date: one queued for the UTC date does not cover a send after Madrid midnight", async () => {
      const { INVENTORY_LIMIT, POPULATIONS, takeInventory } = await activation();
      const NEXT = new Date("2026-12-24T11:00:00Z"); // 12:00 Madrid on the 24th
      await order("SHP 1", { stage: "closed" });
      const e1 = await entitlement(1, "SHP 1", "first", "spent");
      const e2 = await entitlement(2, "SHP 1", "reminder", "spent");
      // 23:30 Madrid on the 23rd: the 23rd's digest, no longer anyone's work on the 24th.
      await attempt(5, await proposal(3, e1, "accepted", { dispatchedAt: "2026-12-23T22:30:00Z" }), "2026-12-23T22:30:00Z", "accepted");
      // 00:30 Madrid on the 24th (still the 23rd in UTC): the 24th's digest.
      const late = await attempt(6, await proposal(4, e2, "accepted", { dispatchedAt: "2026-12-23T23:30:00Z" }), "2026-12-23T23:30:00Z", "accepted");
      const read = async () => items(await takeInventory(INVENTORY_LIMIT, POPULATIONS, NEXT), "pickup-dispatched-attempts");
      expect(await read()).toEqual([late]);
      await q(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ('pickup-sent:2026-12-23', 's', 'b')`);
      expect(await read()).toEqual([late]);
      // Queued twice for the same date: one marker (the outbox's dedupe), and the attempt leaves P6.
      for (let i = 0; i < 2; i++) await q(`INSERT INTO ops_alerts (dedupe_key, subject, body) VALUES ('pickup-sent:2026-12-24', 's', 'b') ON CONFLICT (dedupe_key) DO NOTHING`);
      expect(await q(`SELECT count(*)::int AS n FROM ops_alerts WHERE dedupe_key = 'pickup-sent:2026-12-24'`)).toEqual([{ n: 1 }]);
      expect(await read()).toEqual([]);
    });
  });
});
