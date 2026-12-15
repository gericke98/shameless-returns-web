// scripts/cancel-stray-submission.ts — cancel the "strays" of one order: its
// accepted submissions that never got a Shopify return or a booking
// (cancel-stray plan, rev 1 → Coordinator decisions → REV 2 → REV 3).
//
// What it writes, and only that: each stray's submission becomes `cancelled`
// with who (`cancelled_by`) and why (`cancel_evidence`), its admission
// sequence moves on, and one ops_alerts row per stray records the operator,
// the evidence, the write barrier and what Shopify and Amphora said. All
// strays of the order in ONE statement inside ONE transaction: every CAS must
// land or `assert_true` rolls the whole batch back (nothing written).
//
// What it never touches: `orders` (any booking/tracking marker refuses),
// productsorder selections (main has no selection ownership, so the command
// cannot know which selection a stray owns — REV 2), Shopify, Amphora,
// Stripe, email. A customer's REQUESTED Shopify return stays open; declining
// it is an operator step.
//
// It runs ONLY inside the F4-cutover write barrier (project paused, every
// writer drained): a customer submit paused between its acceptance and
// `returnCreate` is indistinguishable from a stray, and only the barrier
// fences it (Codex r1 P1-1). `--barrier` records that evidence; it does not
// create the exclusion.
//
// Exchange demand needs no write: `openExchangeDemand` reads accepted
// submissions only (lib/settlement/ledger.ts openDemandWhere).
//
// NOT "use server". Providers are parameters (tests fake them).
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { WriteCapability } from "@/lib/server/identity";
import type { AmphoraReturnsListing, ListedAmphoraReturn } from "@/lib/server/amphoraListing";
import type { OrderReturnsRead } from "./shopifyOrderReturns";
import {
  allDbChecksHold,
  DB_CHECKS,
  dbCheckColumns,
  lacksReturnIdentity,
  providerChecks,
  refusalsOf,
  type ProviderEvidence,
  type StrayCheck,
  type StrayLine,
  type TouchingReturn,
} from "./strayEligibility";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export type StrayProviders = {
  orderReturns: (shopifyOrderId: string) => Promise<OrderReturnsRead>;
  amphoraReturnsSince: (since: Date) => Promise<AmphoraReturnsListing>;
};

export type StrayDecision = { by: string; evidence: string; barrier: string };

export type StrayCase = {
  submissionId: string;
  orderId: string;
  orderNumber: string | null;
  createdAt: Date;
  acceptedAt: Date | null;
  method: string;
  tender: string;
  chargeCents: number;
  seq: number;
  lines: StrayLine[];
  checks: StrayCheck[];
  touching: TouchingReturn[];
  bound: ListedAmphoraReturn[];
  amphoraRead: string;
  refusals: string[];
};

export type StrayOutcome =
  | { kind: "invalid"; reason: string }
  | { kind: "refused"; orderId: string; reason: string; cases: StrayCase[] }
  | { kind: "already-cancelled"; orderId: string; previous: Array<{ submissionId: string; by: string; evidence: string }> }
  | { kind: "dry-run"; orderId: string; cases: StrayCase[] }
  | { kind: "changed-meanwhile"; orderId: string; cases: StrayCase[] }
  | { kind: "cancelled"; orderId: string; cases: StrayCase[]; alerts: number };

/**
 * One day before the order's creation: no Amphora return bound to the order
 * can be created before the order, and the margin absorbs any reading of the
 * spec's zone-less `created_after` (UTC or Spain's local time). Scanning more
 * than needed only costs pages.
 */
const amphoraLowerBound = (orderCreatedAt: Date) => new Date(orderCreatedAt.getTime() - 24 * 60 * 60 * 1000);

/** Every census row (optionally of one order), with every DB check's finding. */
async function censusRows(orderId: string | null) {
  const s = sql`s`;
  return rowsOf(
    await readQuery(sql`
      SELECT s.id::text AS id, s.order_id, o.order_number, s.created_at, s.accepted_at, s.return_method,
             s.tender, s.stripe_charge_cents, s.admission_seq,
             (SELECT coalesce(json_agg(json_build_object(
                        'productsorderId', sl.productsorder_id,
                        'fulfillmentLineItemId', sl.fulfillment_line_item_id,
                        'returnLineItemId', sl.return_line_item_id,
                        'action', sl.action) ORDER BY sl.productsorder_id), '[]'::json)
                FROM submission_lines sl WHERE sl.submission_id = s.id) AS lines,
             ${dbCheckColumns(s)}
        FROM return_submissions s
        LEFT JOIN orders o ON o.id = s.order_id
       WHERE ${lacksReturnIdentity(s)}
         ${orderId === null ? sql`` : sql`AND s.order_id = ${orderId}`}
       ORDER BY s.order_id, s.accepted_at, s.id`)
  );
}

function caseOf(row: any, evidence: ProviderEvidence): StrayCase {
  const lines: StrayLine[] = (row.lines ?? []).map((l: any) => ({
    productsorderId: Number(l.productsorderId),
    fulfillmentLineItemId: l.fulfillmentLineItemId ?? null,
    returnLineItemId: l.returnLineItemId ?? null,
    action: String(l.action),
  }));
  const dbChecks: StrayCheck[] = DB_CHECKS.map((c, i) => {
    const found = row[`c${i}`] ?? null;
    return { code: c.code, label: c.label, ok: found === null, found };
  });
  const provider = providerChecks(String(row.order_id), lines, evidence);
  const checks = [...dbChecks, ...provider.checks];
  return {
    submissionId: String(row.id),
    orderId: String(row.order_id),
    orderNumber: row.order_number ?? null,
    createdAt: new Date(row.created_at),
    acceptedAt: row.accepted_at ? new Date(row.accepted_at) : null,
    method: String(row.return_method),
    tender: String(row.tender),
    chargeCents: Number(row.stripe_charge_cents),
    seq: Number(row.admission_seq),
    lines,
    checks,
    touching: provider.touching,
    bound: provider.bound,
    amphoraRead: evidence.amphora.ok
      ? `complete read since ${evidence.amphora.createdAfter}: ${evidence.amphora.pages} page(s), ${evidence.amphora.records.length} record(s)`
      : `unreadable: ${evidence.amphora.reason}`,
    refusals: refusalsOf(checks),
  };
}

/** Provider evidence for each order: one Shopify read per order, ONE Amphora listing from the earliest bound. */
async function evidenceFor(orderIds: readonly string[], providers: StrayProviders): Promise<Map<string, ProviderEvidence>> {
  const shopify = new Map<string, OrderReturnsRead>();
  for (const id of orderIds) shopify.set(id, await providers.orderReturns(id));
  const created = [...shopify.values()].flatMap((r) => (r.ok ? [r.orderCreatedAt.getTime()] : []));
  const listing: AmphoraReturnsListing | null = created.length
    ? await providers.amphoraReturnsSince(amphoraLowerBound(new Date(Math.min(...created))))
    : null;
  const out = new Map<string, ProviderEvidence>();
  for (const id of orderIds) {
    const s = shopify.get(id)!;
    const amphora: AmphoraReturnsListing = !s.ok
      ? { ok: false, reason: "not read: the order's creation time is unknown (Shopify unreadable)" }
      : listing!;
    out.set(id, { shopify: s, amphora });
  }
  return out;
}

/**
 * `--list`: EVERY accepted submission lacking complete return identity, on
 * every order, each with its verdict (eligible, or every refusal). Read-only.
 * F4 cutover: inside its barrier this must show zero unresolved rows (or a
 * named disposition for each) before 0017.
 */
export async function listStrays(providers: StrayProviders): Promise<StrayCase[]> {
  const rows = await censusRows(null);
  const evidence = await evidenceFor([...new Set(rows.map((r) => String(r.order_id)))], providers);
  return rows.map((r) => caseOf(r, evidence.get(String(r.order_id))!));
}

const blank = (v: string) => !/\S/.test(v);

/**
 * `--order <id>`: cancel every stray of one order, all or nothing. Dry run
 * unless `write`. Every check is read afresh here, providers included; with
 * `write`, the DB half is re-stated in the cancelling statement itself.
 */
export async function cancelStrays(
  cap: WriteCapability,
  orderId: string,
  d: StrayDecision,
  options: { write: boolean },
  providers: StrayProviders
): Promise<StrayOutcome> {
  if (!/^\d+$/.test(orderId)) return { kind: "invalid", reason: `order-not-found: ${JSON.stringify(orderId)} is not a Shopify order id` };
  if (blank(d.by)) return { kind: "invalid", reason: "who (--by) is required" };
  if (blank(d.evidence)) return { kind: "invalid", reason: "why (--evidence) is required" };
  if (options.write && blank(d.barrier)) {
    return { kind: "invalid", reason: "--write runs only inside the write barrier: --barrier \"<who paused, when, drain check>\" is required" };
  }
  const [order] = rowsOf(await readQuery(sql`SELECT id, order_number FROM orders WHERE id = ${orderId}`));
  if (!order) return { kind: "invalid", reason: `order-not-found: no order ${orderId}` };

  const rows = await censusRows(orderId);
  if (rows.length === 0) {
    const previous = rowsOf(
      await readQuery(sql`
        SELECT id::text AS id, cancelled_by, cancel_evidence FROM return_submissions
         WHERE order_id = ${orderId} AND state = 'cancelled' AND cancelled_by IS NOT NULL
         ORDER BY id`)
    );
    if (previous.length > 0) {
      return {
        kind: "already-cancelled",
        orderId,
        previous: previous.map((p) => ({ submissionId: String(p.id), by: String(p.cancelled_by), evidence: String(p.cancel_evidence) })),
      };
    }
    return { kind: "invalid", reason: `no-stray: order ${orderId} has no accepted submission without its return identity` };
  }

  const evidence = (await evidenceFor([orderId], providers)).get(orderId)!;
  const cases = rows.map((r) => caseOf(r, evidence));
  const refused = cases.filter((c) => c.refusals.length > 0);
  if (refused.length > 0) {
    return { kind: "refused", orderId, reason: `${refused.length} of ${cases.length} stray(s) refused: nothing is cancelled`, cases };
  }
  if (!options.write) return { kind: "dry-run", orderId, cases };

  const want = JSON.stringify(cases.map((c) => ({ id: c.submissionId, seq: c.seq })));
  const bodies = JSON.stringify(cases.map((c) => ({ id: c.submissionId, body: alertBody(c, d, cases.length) })));
  const subject = `STRAY SUBMISSION CANCELLED — ${order.order_number ?? `order ${orderId}`}`;
  const rs = sql`rs`;
  const other = sql`other`;
  try {
    const [, , result] = await writeDb(cap).transact([
      // The order's row first (its booking markers are re-checked below), then
      // each stray's row, in id order: F1 §10's lock, as resolve-hold takes it.
      sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`,
      sql`SELECT rs.id FROM return_submissions rs
            JOIN jsonb_to_recordset(${want}::jsonb) AS w(id uuid, seq integer) ON w.id = rs.id
           ORDER BY rs.id FOR UPDATE OF rs`,
      sql`
        WITH want AS (
          SELECT w.id, w.seq FROM jsonb_to_recordset(${want}::jsonb) AS w(id uuid, seq integer)
        ),
        s AS (
          UPDATE return_submissions rs
             SET state = 'cancelled', cancelled_by = ${d.by}, cancel_evidence = ${d.evidence},
                 admission_seq = rs.admission_seq + 1
            FROM want w
           WHERE rs.id = w.id AND rs.order_id = ${orderId} AND rs.admission_seq = w.seq
             AND ${lacksReturnIdentity(rs)}
             AND ${allDbChecksHold(rs)}
          RETURNING rs.id
        ),
        a AS (
          INSERT INTO ops_alerts (dedupe_key, subject, body)
          SELECT 'stray-cancelled:' || s.id, ${subject}, b.body
            FROM s JOIN jsonb_to_recordset(${bodies}::jsonb) AS b(id uuid, body text) ON b.id = s.id
          ON CONFLICT (dedupe_key) DO NOTHING
          RETURNING 1
        )
        SELECT assert_true(
                 (SELECT count(*) FROM s) = ${cases.length}
                 AND NOT EXISTS (SELECT 1 FROM return_submissions other
                                  WHERE other.order_id = ${orderId} AND ${lacksReturnIdentity(other)}
                                    AND other.id NOT IN (SELECT id FROM want)),
                 'stray-batch-changed') AS ok,
               (SELECT count(*) FROM a)::int AS alerts`,
    ]);
    return { kind: "cancelled", orderId, cases, alerts: Number(result?.[0]?.alerts ?? 0) };
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return { kind: "changed-meanwhile", orderId, cases };
    throw error;
  }
}

function alertBody(c: StrayCase, d: StrayDecision, batch: number): string {
  return [
    `An operator cancelled a stray submission: accepted, never confirmed in Shopify, never booked,`,
    `never charged (scripts/cancel-stray-submission.ts).`,
    ``,
    `Order:      ${c.orderNumber ?? "(no number)"} (id ${c.orderId})`,
    `Submission: ${c.submissionId} — ${c.method}, ${c.tender}, created ${c.createdAt.toISOString()}, accepted ${c.acceptedAt?.toISOString() ?? "(none)"}`,
    `Lines:      ${c.lines.map((l) => `row ${l.productsorderId} ${l.action} ${l.fulfillmentLineItemId ?? "(no fulfillment line)"}`).join("; ") || "(none)"}`,
    `By:         ${d.by}`,
    `Evidence:   ${d.evidence}`,
    `Barrier:    ${d.barrier}`,
    `Shopify:    ${c.touching.length ? c.touching.map((r) => `${r.id} ${r.status}`).join(", ") : "no return touches its lines"}`,
    `Amphora:    ${c.amphoraRead}; none bound to this order`,
    `Batch:      ${batch} stray(s) of this order, cancelled together`,
    ``,
    `Nothing external was written: no Shopify, Amphora, Stripe or customer email. The`,
    `order's rows and the customer's selection are as they were. A REQUESTED Shopify`,
    `return stays open: declining it and re-running the normal path are operator steps.`,
  ].join("\n");
}

const tick = (c: StrayCheck) => `  ${c.ok ? "✓" : "✗"} ${c.label}${c.ok ? "" : ` — ${c.code}${c.found ? `: ${c.found}` : ""}`}`;

export function describeCase(c: StrayCase): string[] {
  return [
    `submission ${c.submissionId} — order ${c.orderNumber ?? "(no number)"} (id ${c.orderId})`,
    `  created ${c.createdAt.toISOString()}, accepted ${c.acceptedAt?.toISOString() ?? "(none)"}; ${c.method}, ${c.tender}, charged ${c.chargeCents} cents; seq ${c.seq}`,
    `  lines: ${c.lines.map((l) => `row ${l.productsorderId} ${l.action} ${l.fulfillmentLineItemId ?? "(no fulfillment line)"}${l.returnLineItemId ? ` return line ${l.returnLineItemId}` : ""}`).join("; ") || "(none)"}`,
    ...c.checks.map(tick),
    `  Shopify returns touching its lines: ${c.touching.length ? c.touching.map((r) => `${r.id} ${r.status}${r.ours ? " (refuses)" : ""}`).join(", ") : "none"}`,
    `  Amphora: ${c.amphoraRead}; bound to this order: ${c.bound.length ? c.bound.map((r) => `${r.id} ${r.internal_status}`).join(", ") : "none"}`,
    `  verdict: ${c.refusals.length ? `REFUSED (${c.refusals.join("; ")})` : "eligible"}`,
  ];
}

/** What the CLI prints for an outcome; `exitCode` 1 for anything that did not do what was asked. */
export function describeOutcome(o: StrayOutcome): { lines: string[]; exitCode: number } {
  switch (o.kind) {
    case "invalid":
      return { lines: [`NOT written: ${o.reason}`], exitCode: 1 };
    case "refused":
      return { lines: [...o.cases.flatMap(describeCase), `NOT written: ${o.reason}`], exitCode: 1 };
    case "already-cancelled":
      return { lines: o.previous.map((p) => `already cancelled by ${p.by}: ${p.evidence} (submission ${p.submissionId})`), exitCode: 0 };
    case "dry-run":
      return {
        lines: [
          ...o.cases.flatMap(describeCase),
          `would cancel ${o.cases.length} stray(s) of order ${o.orderId}: ${o.cases.map((c) => c.submissionId).join(", ")}`,
          `DRY: nothing written. Pass --write (inside the barrier, with --barrier).`,
        ],
        exitCode: 0,
      };
    case "changed-meanwhile":
      return { lines: [`NOT written: order ${o.orderId} changed meanwhile — nothing was cancelled; read it again`], exitCode: 1 };
    case "cancelled":
      return {
        lines: [
          `cancelled ${o.cases.length} stray(s) of order ${o.orderId}: ${o.cases.map((c) => c.submissionId).join(", ")} — ${o.alerts} alert(s) queued`,
        ],
        exitCode: 0,
      };
  }
}

export function describeList(cases: readonly StrayCase[]): string[] {
  const eligible = cases.filter((c) => c.refusals.length === 0).length;
  return [
    ...cases.flatMap(describeCase),
    `${cases.length} accepted submission(s) without their return identity: ${eligible} eligible, ${cases.length - eligible} refused.`,
  ];
}
