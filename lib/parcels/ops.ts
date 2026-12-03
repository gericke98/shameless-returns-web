import "server-only";
// F4-4a §6 table + R3-2/R3-3/R3-8/R3-9: the ONE audited command per refusal
// class, as functions `scripts/registration-ops.ts` runs (and the tests drive).
// Every command names who ran it (`by`) and, where it decides something, the
// evidence. Providers (Amphora, Shopify, Stripe) are injected.
//
//   sheet                  census CSV, one row per discovered return / Amphora
//                          record / label, with a SUGGESTED parcel (suggestion only)
//   decide                 the operator's edited sheet → one decision per parcel
//                          → recordLegacyParcel (nothing links without it)
//   link                   join a submission to an existing parcel (a decision)
//   dispose                a row (`line_dispositions`) or a discovered subject
//                          (`parcel_dispositions`) — terminal, with evidence
//   allocate               split a short SKU: explicit reservations (trigger-capped)
//   awaiting-registration  starts the §4 investigation clock
//   release-stale          a stale `awaiting_payment` holder, abandoned only on
//                          Stripe's word (the existing settleCheckoutSession)
//   resolve-shortfall / bind-shortfall
//   reissue                a new parcel for a re-issued label; the old one superseded
//   cancel                 the registration command (R3-9): the whole parcel, once
//   resolve-investigation  settled | disposition:<id> | transferred:<id>, with evidence
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { readQuery, writeDb } from "@/db/drizzle";
import type { SystemTarget } from "@/lib/server/identity";
import { cancellableAccepted, isAwaitingPayment } from "@/lib/submissionStates";
import { recordLegacyParcel, recordParcelDecision, type ParcelDecisionPayload } from "./legacyParcel";
import { registrationLocks, rowLocks } from "./locks";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];
const need = (value: string | undefined | null, what: string): string => {
  if (!value || !value.trim()) throw new Error(`${what} is required`);
  return value.trim();
};

// ── sheet / decide (R3-2) ────────────────────────────────────────────────────

export const SHEET_COLUMNS = [
  "order_id",
  "subject_kind",
  "subject_id",
  "suggested_parcel",
  "parcel",
  "method",
  "amphora_return_id",
  "label_id",
  "locator",
  "carrier",
  "carrier_url",
  "status",
  "evidence_note",
] as const;

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * One row per discovered subject. The SUGGESTION groups an order's subjects
 * into one parcel when the order has exactly one Shopify return and at most
 * one Amphora record and one label; otherwise every subject gets its own
 * suggestion and the operator groups them. `parcel` is left for the operator.
 */
export async function sheet(order?: string): Promise<string> {
  const evidence = rowsOf(
    await readQuery(sql`
      SELECT order_id, subject_kind, subject_id, payload FROM cutover_evidence
       WHERE subject_kind IN ('shopify_return', 'amphora_record', 'label')
         ${order ? sql`AND order_id = ${order}` : sql``}
       ORDER BY order_id, subject_kind, subject_id`)
  );
  const byOrder = new Map<string, any[]>();
  for (const e of evidence) byOrder.set(String(e.order_id), [...(byOrder.get(String(e.order_id)) ?? []), e]);
  const lines = [SHEET_COLUMNS.join(",")];
  for (const [orderId, items] of Array.from(byOrder)) {
    const count = (k: string) => items.filter((i) => i.subject_kind === k).length;
    const single = count("shopify_return") === 1 && count("amphora_record") <= 1 && count("label") <= 1;
    const amphora = items.find((i) => i.subject_kind === "amphora_record");
    const label = items.find((i) => i.subject_kind === "label");
    items.forEach((item, n) => {
      const suggestion = single ? `${orderId}-1` : `${orderId}-${n + 1}`;
      const ret = single ? amphora?.payload : item.subject_kind === "amphora_record" ? item.payload : null;
      lines.push(
        [
          orderId,
          item.subject_kind,
          item.subject_id,
          suggestion,
          "",
          // Suggested lane: an Amphora record → AMPHORA; a Correos label alone → CORREOS.
          ret ? "AMPHORA" : label || item.subject_kind === "label" ? "CORREOS" : "",
          ret?.id ?? "",
          single ? label?.subject_id ?? "" : item.subject_kind === "label" ? item.subject_id : "",
          item.subject_kind === "label" ? item.payload?.trackingNumber ?? "" : "",
          item.subject_kind === "label" ? "CORREOS" : ret?.carrier ?? "",
          "",
          ret?.internal_status ?? "",
          "",
        ]
          .map(csvCell)
          .join(",")
      );
    });
  }
  return lines.join("\n") + "\n";
}

/** Parse the sheet strictly: the header, then rows of exactly its columns. */
export function parseSheet(text: string): Array<Record<(typeof SHEET_COLUMNS)[number], string>> {
  const records: string[][] = [];
  let cell = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((c) => c !== "")) records.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    if (row.some((c) => c !== "")) records.push(row);
  }
  const [header, ...body] = records;
  if (!header || header.join(",") !== SHEET_COLUMNS.join(",")) throw new Error(`sheet header must be ${SHEET_COLUMNS.join(",")}`);
  return body.map((cells, n) => {
    if (cells.length !== SHEET_COLUMNS.length) throw new Error(`sheet line ${n + 2}: expected ${SHEET_COLUMNS.length} columns`);
    return Object.fromEntries(SHEET_COLUMNS.map((c, i) => [c, cells[i].trim()])) as any;
  });
}

export type DecideOutcome = { parcel: string; orderId: string; decisionId: string | null; result: string };

/**
 * The operator's sheet → decisions. Rows with an empty `parcel` are not
 * decided (listed). Rows sharing a `parcel` value are ONE parcel: its Shopify
 * returns, and at most one Amphora record, label, method. One decision per
 * parcel, then recordLegacyParcel. A parcel whose rows disagree refuses.
 */
export async function decide(job: SystemTarget, text: string, by: string, opts: { write: boolean }): Promise<DecideOutcome[]> {
  need(by, "--by");
  const rows = parseSheet(text);
  const parcels = new Map<string, typeof rows>();
  for (const r of rows) if (r.parcel) parcels.set(r.parcel, [...(parcels.get(r.parcel) ?? []), r]);
  const out: DecideOutcome[] = [];
  for (const [parcel, members] of Array.from(parcels)) {
    const orders = new Set(members.map((m) => m.order_id));
    const one = (k: (typeof SHEET_COLUMNS)[number]) => Array.from(new Set(members.map((m) => m[k]).filter(Boolean)));
    const problems: string[] = [];
    if (orders.size !== 1) problems.push("rows of several orders");
    for (const k of ["method", "amphora_return_id", "label_id", "locator", "carrier", "carrier_url", "status"] as const) {
      if (one(k).length > 1) problems.push(`several ${k} values`);
    }
    const method = one("method")[0];
    if (!method || !["CORREOS", "AMPHORA", "SELF"].includes(method)) problems.push(`method ${method ?? "(none)"}`);
    const returns = members.filter((m) => m.subject_kind === "shopify_return").map((m) => m.subject_id);
    if (returns.length === 0) problems.push("no Shopify return");
    const orderId = members[0].order_id;
    if (problems.length) {
      out.push({ parcel, orderId, decisionId: null, result: `refused: ${problems.join("; ")}` });
      continue;
    }
    const payload: ParcelDecisionPayload = {
      returns: returns.sort(),
      method: method as ParcelDecisionPayload["method"],
      amphoraReturnId: one("amphora_return_id")[0] ?? null,
      labelId: one("label_id")[0] ? Number(one("label_id")[0]) : null,
      locator: one("locator")[0] ?? null,
      carrier: one("carrier")[0] ?? null,
      carrierUrl: one("carrier_url")[0] ?? null,
      status: one("status")[0] ?? null,
    };
    if (!opts.write) {
      out.push({ parcel, orderId, decisionId: null, result: `would decide ${JSON.stringify(payload)}` });
      continue;
    }
    // Idempotent per sheet parcel: the same parcel decided again is found, not duplicated.
    const [existing] = rowsOf(
      await readQuery(sql`SELECT id FROM parcel_decisions WHERE order_id = ${orderId} AND payload @> ${JSON.stringify(payload)}::jsonb
                           AND evidence ->> 'sheetParcel' = ${parcel}`)
    );
    const decisionId = existing
      ? String(existing.id)
      : await recordParcelDecision(job as any, {
          orderId,
          payload,
          decidedBy: by,
          evidence: { sheetParcel: parcel, subjects: members.map((m) => `${m.subject_kind}:${m.subject_id}`), note: one("evidence_note") },
        });
    const result = await recordLegacyParcel(job as any, decisionId);
    out.push({ parcel, orderId, decisionId, result: result.ok ? `recorded ${result.registrationId}` : `held:${result.held}` });
  }
  return out;
}

// ── link / dispose / allocate / awaiting ─────────────────────────────────────

/** Join a submission to an existing live parcel (an operator decision, with its Shopify return). */
export async function link(
  job: SystemTarget,
  input: { registrationId: string; submissionId: string; shopifyReturnId: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [reg] = rowsOf(await readQuery(sql`SELECT id, order_id, state FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg || reg.state !== "live") return `refused: registration ${input.registrationId} is not live`;
  if (!opts.write) return `would link submission ${input.submissionId} to ${input.registrationId}`;
  const decisionId = randomUUID();
  await writeDb(job).transact([
    ...registrationLocks(input.registrationId),
    sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
        VALUES (${decisionId}, ${reg.order_id},
                ${JSON.stringify({ kind: "link", registrationId: input.registrationId, submissionId: input.submissionId, returns: [input.shopifyReturnId] })}::jsonb,
                ${input.by}, ${JSON.stringify({ note: input.evidence })}::jsonb)`,
    sql`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
        VALUES (${input.registrationId}, ${input.submissionId}, ${reg.order_id}, ${input.shopifyReturnId}, ${input.by}, ${decisionId})
        ON CONFLICT (registration_id, submission_id) DO NOTHING`,
  ]);
  return `linked submission ${input.submissionId} to ${input.registrationId} (decision ${decisionId})`;
}

export const LINE_DISPOSITIONS = ["not-a-return", "paid-outside", "no-payment-decided"] as const;
export const PARCEL_DISPOSITIONS = ["never-shipped", "historical-settled", "duplicate-record"] as const;

/**
 * A row's terminal disposition: from now on nothing pays for it (Codex F2).
 *
 * Disposition and admission exclude each other under the SAME locks (R3-5):
 * the submissions that ever held the row ORDER BY id, their shipments, the
 * row's live parcel, then the row itself (ops level). After them, in one
 * transaction, the disposition is refused when a live submission still holds
 * the row (that submission owns it: cancel it first) or when any non-
 * reconciliation settlement operation already names the row (an admitted
 * obligation — even a rejected one is resent by recovery). The admission CAS
 * (ledger.ts insertAdmission) and the legacy writers refuse a disposed row.
 */
export async function disposeRow(
  job: SystemTarget,
  input: { productsorderId: number; disposition: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  if (!(LINE_DISPOSITIONS as readonly string[]).includes(input.disposition)) {
    return `refused: --disposition must be one of ${LINE_DISPOSITIONS.join(", ")}`;
  }
  const po = Number(input.productsorderId);
  const [row] = rowsOf(await readQuery(sql`SELECT id, order_id FROM productsorder WHERE id = ${po}`));
  if (!row) return `refused: no row ${po}`;
  if (!opts.write) return `would dispose row ${po} as ${input.disposition}`;
  let results: any[];
  try {
    results = await writeDb(job).transact([
      ...rowLocks(po),
      sql`SELECT assert_true(NOT EXISTS (
            SELECT 1 FROM submission_lines sl
             WHERE sl.productsorder_id = ${po}
               AND sl.submission_state IN ('awaiting_payment', 'processing', 'accepted', 'failed')), 'row-held-by-live-submission')`,
      sql`SELECT assert_true(NOT EXISTS (
            SELECT 1 FROM settlement_operations o JOIN return_submissions s ON s.id = o.submission_id
             WHERE ${po} = ANY (o.members) AND s.state <> 'reconciled'), 'row-has-admitted-obligation')`,
      sql`
        INSERT INTO line_dispositions (productsorder_id, order_id, disposition, evidence, decided_by)
        VALUES (${po}, ${row.order_id}, ${input.disposition}, ${JSON.stringify({ note: input.evidence })}::jsonb, ${input.by})
        ON CONFLICT (productsorder_id) DO NOTHING
        RETURNING productsorder_id`,
    ]);
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return `refused: ${pg.message}`;
    throw error;
  }
  const written = rowsOf(results[results.length - 1]);
  return written.length ? `disposed row ${po} as ${input.disposition}` : `row ${po} was already disposed`;
}

/** A discovered return / Amphora record / label that belongs to no parcel, disposed with evidence. */
export async function disposeSubject(
  job: SystemTarget,
  input: { orderId: string; kind: string; subjectId: string; disposition: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  if (!["shopify_return", "amphora_record", "label"].includes(input.kind)) return `refused: --kind ${input.kind}`;
  if (!(PARCEL_DISPOSITIONS as readonly string[]).includes(input.disposition)) {
    return `refused: --disposition must be one of ${PARCEL_DISPOSITIONS.join(", ")}`;
  }
  if (!opts.write) return `would dispose ${input.kind} ${input.subjectId} as ${input.disposition}`;
  await writeDb(job).execute(sql`
    INSERT INTO parcel_dispositions (order_id, subject_kind, subject_id, disposition, evidence, decided_by)
    VALUES (${input.orderId}, ${input.kind}, ${input.subjectId}, ${input.disposition}, ${JSON.stringify({ note: input.evidence })}::jsonb, ${input.by})
    ON CONFLICT (subject_kind, subject_id) DO NOTHING`);
  return `disposed ${input.kind} ${input.subjectId} as ${input.disposition}`;
}

/**
 * Split a short SKU by hand: one `allocation` reservation per named row, of
 * that row's WHOLE parcel quantity (a reservation is never partial — Codex
 * F1); the capacity trigger caps them.
 */
export async function allocate(
  job: SystemTarget,
  input: { registrationId: string; sku: string; rows: number[]; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  if (input.rows.length === 0) return "refused: --rows names no row";
  const [reg] = rowsOf(await readQuery(sql`SELECT id, order_id FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg) return `refused: no registration ${input.registrationId}`;
  if (!opts.write) return `would allocate ${JSON.stringify(input.rows)} of ${input.sku}`;
  try {
    await writeDb(job).transact([
      ...registrationLocks(input.registrationId),
      sql`
        INSERT INTO receipt_reservations (productsorder_id, registration_id, order_id, sku, units, source, decided_by, evidence)
        SELECT v.po, ${input.registrationId}::uuid, ${reg.order_id}, ${input.sku},
               (SELECT l.quantity FROM parcel_lines l
                 WHERE l.registration_id = ${input.registrationId}::uuid AND l.productsorder_id = v.po AND l.sku = ${input.sku}),
               'allocation', ${input.by}, ${JSON.stringify({ note: input.evidence })}::jsonb
          FROM unnest(${`{${input.rows.map(Number).join(",")}}`}::int[]) AS v(po)`,
    ]);
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (["23514", "23503", "23505", "23502"].includes(pg?.code)) return `refused: ${pg.message}`;
    throw error;
  }
  return `allocated rows ${input.rows.join(", ")} of ${input.sku}`;
}

/** Not registered at Amphora yet: starts the investigation clock (set once). */
export async function awaitingRegistration(
  job: SystemTarget,
  input: { registrationId: string; by: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  if (!opts.write) return `would mark ${input.registrationId} awaiting registration`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE parcel_registrations SET awaiting_registration_since = now()
       WHERE id = ${input.registrationId} AND state = 'live' AND amphora_return_id IS NULL
         AND awaiting_registration_since IS NULL
      RETURNING id`)
  );
  return rows.length ? `${input.registrationId} awaiting registration` : `refused or already marked: ${input.registrationId}`;
}

// ── release-stale (R3-3) ─────────────────────────────────────────────────────

export type StaleSettler = (submissionId: string) => Promise<{ kind: "released" | "paid" | "unsettled"; detail?: string }>;

/** A stale `awaiting_payment` holder: settled on Stripe's word only (released only if the session expired). */
export async function releaseStale(
  input: { submissionId: string; by: string },
  settle: StaleSettler,
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  const [sub] = rowsOf(await readQuery(sql`SELECT id, state FROM return_submissions WHERE id = ${input.submissionId}`));
  if (!sub) return `refused: no submission ${input.submissionId}`;
  if (!isAwaitingPayment(String(sub.state))) return `refused: submission is ${sub.state}, not awaiting payment`;
  if (!opts.write) return `would settle ${input.submissionId} on Stripe's evidence`;
  const out = await settle(input.submissionId);
  return `${out.kind}${out.detail ? `: ${out.detail}` : ""}`;
}

// ── shortfalls ───────────────────────────────────────────────────────────────

export async function resolveShortfall(
  job: SystemTarget,
  input: { shortfallId: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  if (!opts.write) return `would resolve shortfall ${input.shortfallId}`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE receipt_shortfalls
         SET resolved_at = now(), resolved_by = ${input.by}, resolution_evidence = ${JSON.stringify({ note: input.evidence })}::jsonb
       WHERE id = ${input.shortfallId} AND resolved_at IS NULL
      RETURNING id`)
  );
  return rows.length ? `resolved ${input.shortfallId}` : `not open: ${input.shortfallId}`;
}

export async function bindShortfall(
  job: SystemTarget,
  input: { shortfallId: string; registrationId: string; by: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  if (!opts.write) return `would bind shortfall ${input.shortfallId} to ${input.registrationId}`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE receipt_shortfalls rs SET registration_id = r.id
        FROM parcel_registrations r
       WHERE rs.id = ${input.shortfallId} AND r.id = ${input.registrationId} AND r.order_id = rs.order_id
         AND rs.registration_id IS NULL
      RETURNING rs.id`)
  );
  return rows.length ? `bound ${input.shortfallId} to ${input.registrationId}` : `refused: ${input.shortfallId} (other order, or already bound)`;
}

// ── reissue (R3-8) ───────────────────────────────────────────────────────────

/**
 * A re-issued label is a NEW parcel: one transaction under the parcel locks —
 * the old registration becomes `superseded` (its lines follow by the cascading
 * FK and stay as history with its labels and links), the new one gets the
 * links and the unreserved lines, every live shipment moves to it, and the new
 * label (if named) is bound to it. Reserved rows stay in the old parcel: their
 * received units were spent there.
 */
export async function reissue(
  job: SystemTarget,
  input: { registrationId: string; labelId: number | null; locator: string | null; carrier: string | null; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [reg] = rowsOf(await readQuery(sql`SELECT * FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg || reg.state !== "live") return `refused: ${input.registrationId} is not live`;
  if (!opts.write) return `would supersede ${input.registrationId} with a new parcel`;
  const next = randomUUID();
  const decisionId = randomUUID();
  await writeDb(job).transact([
    ...registrationLocks(input.registrationId),
    sql`INSERT INTO parcel_decisions (id, order_id, payload, decided_by, evidence)
        VALUES (${decisionId}, ${reg.order_id},
                ${JSON.stringify({ kind: "reissue", from: input.registrationId, to: next, labelId: input.labelId })}::jsonb,
                ${input.by}, ${JSON.stringify({ note: input.evidence })}::jsonb)`,
    sql`INSERT INTO parcel_registrations (id, order_id, origin, decision_id, locator, carrier)
        VALUES (${next}, ${reg.order_id}, 'legacy', ${decisionId}, ${input.locator}, ${input.carrier})`,
    sql`UPDATE parcel_registrations SET state = 'superseded', superseded_by = ${next}, superseded_at = now()
         WHERE id = ${input.registrationId}`,
    sql`INSERT INTO registration_links (registration_id, submission_id, order_id, shopify_return_id, decided_by, decision_id)
        SELECT ${next}::uuid, k.submission_id, k.order_id, COALESCE(k.shopify_return_id, s.shopify_return_id), ${input.by}, ${decisionId}::uuid
          FROM registration_links k JOIN return_submissions s ON s.id = k.submission_id
         WHERE k.registration_id = ${input.registrationId}`,
    sql`UPDATE return_shipments SET registration_id = ${next}
         WHERE registration_id = ${input.registrationId} AND cancelled_at IS NULL`,
    sql`INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
                                  shopify_return_line_item_id, sku, quantity, source)
        SELECT ${next}::uuid, 'live', l.order_id, l.productsorder_id, l.submission_id, l.shopify_return_line_item_id,
               l.sku, l.quantity, l.source
          FROM parcel_lines l
         WHERE l.registration_id = ${input.registrationId}
           AND NOT EXISTS (SELECT 1 FROM receipt_reservations x WHERE x.productsorder_id = l.productsorder_id)`,
    input.labelId !== null
      ? sql`UPDATE return_labels SET registration_id = ${next} WHERE id = ${input.labelId} AND order_id = ${reg.order_id}`
      : sql`SELECT 1`,
  ]);
  return `superseded ${input.registrationId} by ${next}`;
}

// ── cancel: the registration command (R3-9) ─────────────────────────────────

export type CancelProviders = {
  /** Cancel the parcel's Amphora record once. */
  amphoraCancel(returnId: string): Promise<{ kind: "confirmed" } | { kind: "rejected"; detail: string } | { kind: "unknown"; detail: string }>;
  /** Cancel one member's Shopify return. */
  shopifyCancel(returnGid: string): Promise<{ ok: boolean; detail?: string }>;
};

/**
 * The whole parcel, once: claim every member's cancellation hold and the
 * command (one transaction, R3-5 order), dispatch the Amphora cancel ONCE
 * under the claim token, record the outcome, then — confirmed — cancel each
 * member's Shopify return and finish every member, the shipments and the
 * registration in one transaction. Rejected → every hold is given back.
 * Unknown → the command stays `unknown` and the holds stay (a human resolves
 * it; nothing is dispatched twice). Partial cancel does not exist.
 */
export async function cancelRegistration(
  job: SystemTarget,
  input: { registrationId: string; by: string },
  providers: CancelProviders,
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  const [reg] = rowsOf(await readQuery(sql`SELECT * FROM parcel_registrations WHERE id = ${input.registrationId}`));
  if (!reg || reg.state !== "live") return `refused: ${input.registrationId} is not live`;
  const members = rowsOf(
    await readQuery(sql`
      SELECT sh.submission_id, s.shopify_return_id, k.shopify_return_id AS link_return
        FROM return_shipments sh
        JOIN return_submissions s ON s.id = sh.submission_id
        JOIN registration_links k ON k.registration_id = sh.registration_id AND k.submission_id = sh.submission_id
       WHERE sh.registration_id = ${input.registrationId} AND sh.cancelled_at IS NULL
       ORDER BY sh.submission_id`)
  );
  if (members.length === 0) return "refused: the parcel has no live member";
  const ids = members.map((m) => String(m.submission_id));
  if (!opts.write) return `would cancel parcel ${input.registrationId} (${ids.length} member(s), Amphora ${reg.amphora_return_id ?? "none"})`;

  const commandId = randomUUID();
  const token = randomUUID();
  const idList = sql`${`{${ids.join(",")}}`}::uuid[]`;
  try {
    await writeDb(job).transact([
      ...registrationLocks(input.registrationId),
      sql`
        UPDATE return_submissions SET holder = 'cancellation', holder_since = now()
         WHERE id = ANY (${idList}) AND ${cancellableAccepted(sql`return_submissions`)} AND holder IS NULL
           AND NOT EXISTS (SELECT 1 FROM settlement_operations o WHERE o.submission_id = return_submissions.id)
           AND NOT EXISTS (SELECT 1 FROM settlement_holds h
                            WHERE h.submission_id = return_submissions.id
                              AND (h.resolved_at IS NULL OR h.resolution = 'manual'))`,
      sql`
        INSERT INTO registration_commands (id, registration_id, order_id, kind, members, state, claim_token, dispatched_at, decided_by)
        SELECT ${commandId}, ${input.registrationId}, ${reg.order_id}, 'amphora_cancel', ${idList}, 'dispatched', ${token}, now(), ${input.by}
         WHERE assert_true(
                 (SELECT count(*) FROM return_submissions WHERE id = ANY (${idList}) AND holder = 'cancellation') = ${ids.length},
                 ${`cancel-refused:a member is settled, held or already cancelled`})`,
    ]);
  } catch (error: any) {
    const pg = error?.cause?.code ? error.cause : error;
    if (pg?.code === "RG001") return `refused: ${pg.message}`;
    if (pg?.code === "23505") return "refused: a cancel command for this parcel is already open";
    throw error;
  }

  const outcome = reg.amphora_return_id ? await providers.amphoraCancel(String(reg.amphora_return_id)) : ({ kind: "confirmed" } as const);
  await writeDb(job).execute(sql`
    UPDATE registration_commands SET state = ${outcome.kind}, outcome = ${JSON.stringify(outcome)}::jsonb, outcome_at = now()
     WHERE id = ${commandId} AND claim_token = ${token} AND state = 'dispatched'`);
  if (outcome.kind === "rejected") {
    await writeDb(job).execute(sql`
      UPDATE return_submissions SET holder = NULL, holder_since = NULL
       WHERE id = ANY (${idList}) AND holder = 'cancellation'`);
    return `Amphora refused (${outcome.detail}): nothing cancelled, holds released`;
  }
  if (outcome.kind === "unknown") return `Amphora outcome unknown (${outcome.detail}): command ${commandId} stays unknown, holds kept`;

  const shopifyFailures: string[] = [];
  for (const m of members) {
    const gid = String(m.link_return ?? m.shopify_return_id ?? "");
    if (!gid) continue;
    const r = await providers.shopifyCancel(gid);
    if (!r.ok) shopifyFailures.push(`${gid}: ${r.detail ?? "refused"}`);
  }
  await writeDb(job).transact([
    ...registrationLocks(input.registrationId),
    sql`UPDATE return_submissions SET state = 'cancelled'
         WHERE id = ANY (${idList}) AND holder = 'cancellation' AND ${cancellableAccepted(sql`return_submissions`)}`,
    sql`UPDATE return_shipments SET cancelled_at = now() WHERE registration_id = ${input.registrationId} AND cancelled_at IS NULL`,
    sql`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now() WHERE id = ${input.registrationId} AND state = 'live'`,
  ]);
  return `cancelled parcel ${input.registrationId} (${ids.length} member(s))` +
    (shopifyFailures.length ? `; Shopify return cancel FAILED for ${shopifyFailures.join(", ")} — cancel by hand` : "");
}

// ── investigations (R3-6) ────────────────────────────────────────────────────

export async function resolveInvestigation(
  job: SystemTarget,
  input: { investigationId: string; resolution: string; by: string; evidence: string },
  opts: { write: boolean }
): Promise<string> {
  need(input.by, "--by");
  need(input.evidence, "--evidence");
  const [kind, ref] = input.resolution.split(":", 2) as [string, string | undefined];
  if (!["settled", "disposition", "transferred"].includes(kind)) return "refused: --resolution settled | disposition:<id> | transferred:<id>";
  if (kind !== "settled" && !ref) return `refused: ${kind} names its id (${kind}:<id>)`;
  if (!opts.write) return `would resolve ${input.investigationId} as ${input.resolution}`;
  const rows = rowsOf(
    await writeDb(job).execute(sql`
      UPDATE parcel_investigations
         SET resolved_at = now(), resolution = ${kind}, resolution_ref = ${ref ?? null}, resolved_by = ${input.by},
             resolution_evidence = ${JSON.stringify({ note: input.evidence })}::jsonb
       WHERE id = ${input.investigationId} AND resolved_at IS NULL
      RETURNING id`)
  );
  return rows.length ? `resolved ${input.investigationId} as ${input.resolution}` : `not open: ${input.investigationId}`;
}
