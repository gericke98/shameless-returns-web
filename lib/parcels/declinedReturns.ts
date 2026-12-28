import "server-only";
// S3 = A / F-R4-5 / Q10 (plan 2026-12-24 Addendum A4): the Shopify returns a
// reviewed decision DECLINED, checked by Return GID at the cutover.
//
// The list is explicit input data — a reviewed TSV (for 19 Dec:
// docs/superpowers/plans/2026-12-19-declined17.tsv, recovered from Shopify's
// `return_declined` events), pinned by its sha256 in the runbook — never
// hardcoded here. Each listed return is read LIVE by its own id (the existing
// `readReturnFacts`, lib/settlement/facts.ts) and must be DECLINED on its
// listed order; then it is reconciled with the local census by the census's
// own predicates:
//   outside-census  the order has no return state (RETURN_STATE) and the
//                   return was captured nowhere: nothing local to decide;
//   in-census       the order is in the census: it must be captured, and the
//                   return captured under it;
//   captured        the return's capture is under its listed order, with status
//                   DECLINED; if disposed, only `declined-request` (Q6). A
//                   DECLINED return is in no parcel decision (return-not-open)
//                   and postcondition c places every captured subject exactly
//                   once, so after import-record each captured one IS disposed
//                   declined-request.
// An order whose capture marker exists without the listed return is refused
// whatever its census state (the capture read the order and missed it). Two
// stages, like import/verify: `evidence` (after import-evidence) and `cutoff`
// (inside evidence-drift, after import-record), which also requires every
// captured listed return to BE disposed `declined-request` (a positive check:
// postcondition c counts any placement).
// Read-only: nothing is stored; the report is the step's evidence.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import { CAPTURED, RETURN_STATE } from "./cutover";

const rowsOf = (r: any): any[] => r?.rows ?? r ?? [];

export type DeclinedEntry = { returnGid: string; orderGid: string };

const RETURN_GID = /^gid:\/\/shopify\/Return\/\d+$/;
const ORDER_GID = /^gid:\/\/shopify\/Order\/\d+$/;
const REQUIRED = ["return_gid", "order_gid", "status"] as const;

/** The reviewed list: a TSV whose header names return_gid, order_gid and status; every problem refuses the whole file. */
export function parseDeclinedList(text: string): { ok: true; entries: DeclinedEntry[] } | { ok: false; problems: string[] } {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const header = (lines[0] ?? "").split("\t");
  const problems: string[] = [];
  for (const c of REQUIRED) if (!header.includes(c)) problems.push(`header must name ${c}`);
  if (problems.length) return { ok: false, problems };
  const at = Object.fromEntries(REQUIRED.map((c) => [c, header.indexOf(c)])) as Record<(typeof REQUIRED)[number], number>;
  const entries: DeclinedEntry[] = [];
  const seen = new Set<string>();
  lines.slice(1).forEach((raw, i) => {
    const n = i + 2;
    const cells = raw.split("\t");
    if (cells.length !== header.length) {
      problems.push(`line ${n}: expected ${header.length} cells, found ${cells.length}`);
      return;
    }
    const returnGid = cells[at.return_gid].trim();
    const orderGid = cells[at.order_gid].trim();
    const status = cells[at.status].trim();
    if (!RETURN_GID.test(returnGid)) problems.push(`line ${n}: return_gid ${JSON.stringify(returnGid)} is not a Return GID`);
    if (!ORDER_GID.test(orderGid)) problems.push(`line ${n}: order_gid ${JSON.stringify(orderGid)} is not an Order GID`);
    if (status !== "DECLINED") problems.push(`line ${n}: status ${status || "(empty)"}, not DECLINED`);
    if (seen.has(returnGid)) problems.push(`line ${n}: return ${returnGid} listed twice`);
    seen.add(returnGid);
    entries.push({ returnGid, orderGid });
  });
  if (lines.length < 2) problems.push("the list lists no return");
  return problems.length ? { ok: false, problems } : { ok: true, entries };
}

/** A live read of one return by its id (readReturnFacts's shape). */
export type DeclinedProviders = {
  returnById: (
    returnGid: string
  ) => Promise<{ ok: true; value: { returnGid: string; orderGid: string; status: string } | null } | { ok: false; error: string }>;
};

export type DeclinedOutcome = {
  returnGid: string;
  orderGid: string;
  live: { status: string; orderGid: string } | null;
  census: "outside-census" | "in-census" | "captured";
  capturedStatus: string | null;
  disposition: string | null;
  refused: string[];
};

export type DeclinedStage = "evidence" | "cutoff";

export type DeclinedReport = { ok: boolean; stage: DeclinedStage; checkedAt: string; outcomes: DeclinedOutcome[] };

/** Every listed return read live and reconciled with the census; each is reported, whatever the others did. */
export async function verifyDeclined(
  providers: DeclinedProviders,
  entries: readonly DeclinedEntry[],
  stage: DeclinedStage = "evidence"
): Promise<DeclinedReport> {
  const checkedAt = new Date().toISOString();
  const outcomes: DeclinedOutcome[] = [];
  for (const entry of entries) {
    const refused: string[] = [];
    const read = await providers.returnById(entry.returnGid);
    let live: DeclinedOutcome["live"] = null;
    if (!read.ok) refused.push(`unreadable:${read.error}`);
    else if (!read.value) refused.push("not-found");
    else {
      live = { status: read.value.status, orderGid: read.value.orderGid };
      if (read.value.returnGid !== entry.returnGid) refused.push(`other-return:${read.value.returnGid}`);
      if (read.value.orderGid !== entry.orderGid) refused.push(`other-order:${read.value.orderGid}`);
      if (read.value.status !== "DECLINED") refused.push(`not-declined:${read.value.status}`);
    }
    const orderId = entry.orderGid.split("/").pop()!;
    const [local] = rowsOf(
      await readQuery(sql`
        SELECT EXISTS (SELECT 1 FROM orders o WHERE o.id = ${orderId} AND ${RETURN_STATE(sql`o`)}) AS in_census,
               ${CAPTURED(sql`${orderId}::text`)} AS order_captured,
               (SELECT e.order_id FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return' AND e.subject_id = ${entry.returnGid}) AS captured_under,
               (SELECT e.payload ->> 'status' FROM cutover_evidence e WHERE e.subject_kind = 'shopify_return' AND e.subject_id = ${entry.returnGid}) AS captured_status,
               (SELECT d.disposition FROM parcel_dispositions d WHERE d.subject_kind = 'shopify_return' AND d.subject_id = ${entry.returnGid}) AS disposition,
               (SELECT d.order_id FROM parcel_dispositions d WHERE d.subject_kind = 'shopify_return' AND d.subject_id = ${entry.returnGid}) AS disposed_under`)
    );
    const capturedUnder = local?.captured_under == null ? null : String(local.captured_under);
    const capturedStatus = local?.captured_status == null ? null : String(local.captured_status);
    const disposition = local?.disposition == null ? null : String(local.disposition);
    let census: DeclinedOutcome["census"];
    if (capturedUnder !== null) {
      census = "captured";
      if (capturedUnder !== orderId) refused.push(`captured-under-other-order:${capturedUnder}`);
      else {
        // Codex code review P2-2: each local fact checked on its own, all under the listed order.
        if (local?.order_captured !== true) refused.push(local?.in_census === true ? "in-census-not-captured" : "captured-without-marker");
        if (capturedStatus !== "DECLINED") refused.push(`captured-not-declined:${capturedStatus ?? "(none)"}`);
        if (disposition !== null && String(local.disposed_under) !== orderId) refused.push(`disposed-under-other-order:${local.disposed_under}`);
        if (disposition !== null && disposition !== "declined-request") refused.push(`disposed-as:${disposition}`);
        if (disposition === null && stage === "cutoff") refused.push("not-disposed");
      }
    } else if (local?.order_captured === true) {
      census = local?.in_census === true ? "in-census" : "outside-census";
      refused.push("captured-return-missing");
    } else if (local?.in_census === true) {
      census = "in-census";
      refused.push("in-census-not-captured");
    } else census = "outside-census";
    outcomes.push({ returnGid: entry.returnGid, orderGid: entry.orderGid, live, census, capturedStatus, disposition, refused });
  }
  return { ok: outcomes.every((o) => o.refused.length === 0), stage, checkedAt, outcomes };
}
