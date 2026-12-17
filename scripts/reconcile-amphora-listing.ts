/**
 * The read-only reconciliation before the complete-listing deploy (plan
 * 2026-12-14, "Reconciliation"). It READS: the database by SELECT, Shopify
 * through the existing read helpers, Amphora through the complete reader and
 * the stock reader. It writes nothing anywhere except its report:
 *
 *   .reconcile/amphora-listing-<UTC stamp>.json   (gitignored, mode 0600 —
 *                                                   it holds order ids)
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/reconcile-amphora-listing.ts \
 *     --protected <path>
 *
 * --protected names a JSON file listing the submissions settled BY HAND:
 *   [{ "submissionId": "<uuid>", "expectedHoldId": "<uuid>" | null }, ...]
 * Each is read by its own ids and must show its hand-resolved hold (review
 * F2). Without the file the report is INCOMPLETE. The file must name EXACTLY
 * the submissions of every operator hold opened since 2026-11-25T17:39:24Z,
 * read from the database on its own (Codex P0-2): any missing, unexpected or
 * unresolved one makes the report INCOMPLETE.
 *
 * The report (lib/server/amphoraReconciliation.ts):
 *   1. page-1-only vs full match sets from ONE traversal; conflicts added/withdrawn;
 *   2. the auto-approve preview (D4) for every outstanding order, with the capped forecast;
 *   3. amphora-sync sizing for F-D: status changes and emails by return, milestone and kind;
 *   4. receipt shortfalls: open / reopen / resolve, stage progression and alerts due;
 *   5. the Shopify notifications settlement would cause;
 *   6. the measured times.
 * Every source is listed with its read time. INCOMPLETE (exit 1) when any
 * source is incomplete or an order is not accounted for: such a report cannot
 * approve a deploy. Output is diagnostic only.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { describeErrorWithStack } from "@/lib/describeError";

// db/queries.ts wraps some exports in React's request-scoped cache(), absent outside Next.
const R = React as any;
if (typeof R.cache !== "function") R.cache = (fn: any) => fn;

async function main() {
  const { inArray } = await import("drizzle-orm");
  const { default: db } = await import("@/db/drizzle");
  const { opsAlerts, receiptShortfalls } = await import("@/db/schema");
  const queries = await import("@/db/queries");
  const { autoApproveConfig } = await import("@/lib/server/autoApproveConfig");
  const { readAmphoraReturns, LISTING_BUDGET_MS } = await import("@/lib/server/amphoraListing");
  const { previewAutoApprove } = await import("@/lib/server/autoApprovePreview");
  const { systemTarget } = await import("@/lib/server/identity");
  const { runReconciliation } = await import("@/lib/server/amphoraReconciliation");
  const { parseProtectedList } = await import("@/lib/server/protectedSubmissions");
  const { readProtectedEvidence, readOperatorHoldRoster } = await import("@/lib/server/protectedSubmissionsRead");

  // The hand-settled submissions to show (review F2); a malformed file stops the run.
  const at = process.argv.indexOf("--protected");
  const protectedList = at === -1 ? null : parseProtectedList(JSON.parse(readFileSync(process.argv[at + 1], "utf8")));
  type ReconcileOrder = import("@/lib/server/amphoraReconciliation").ReconcileOrder;

  // The same knobs the cron reads, through the cron's own resolver (review F3).
  const config = autoApproveConfig();
  const { cap, graceDays } = config;
  // Admission reads no fee table and no legacy terms (D4 = A, plan rev 4.3 #8):
  // rows no accepted submission owns are held legacy-unapproved from the
  // database alone, so the preview needs no legacy readers.

  const commit = (() => {
    try {
      return execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    } catch {
      return "(unknown)";
    }
  })();

  const report = await runReconciliation(
    {
      listing: () =>
        readAmphoraReturns({ kind: "all" }, { caller: "reconcile-amphora-listing", deadline: Date.now() + LISTING_BUDGET_MS }),
      outstandingOrders: () => queries.getOrdersWithUnsettledReturns(),
      ordersByIds: async (ids) => {
        const out = new Map<string, ReconcileOrder>();
        for (const id of ids) {
          const order = await queries.getOrderByIdFresh(id);
          if (order) out.set(id, order);
        }
        return out;
      },
      variantSkus: queries.getVariantSkusByIds,
      shopifyReturnStatuses: queries.getReturnStatusesByIds,
      shortfallRows: () => db.select().from(receiptShortfalls),
      acceptedAlerts: async (keys) => {
        if (keys.length === 0) return new Map();
        const rows = await db
          .select({ key: opsAlerts.dedupeKey, at: opsAlerts.acceptedAt })
          .from(opsAlerts)
          .where(inArray(opsAlerts.dedupeKey, keys));
        return new Map(rows.filter((r) => r.at).map((r) => [r.key, r.at as Date]));
      },
      preview: (input) => previewAutoApprove({ ...input, graceDays, cap, orderTarget: (orderId) => systemTarget(orderId, "reconcile-amphora-listing") }),
      now: () => new Date(),
      config,
      protectedList,
      readProtected: (entry) => readProtectedEvidence(entry),
    operatorHoldRoster: readOperatorHoldRoster,
    },
    commit
  );

  const dir = join(process.cwd(), ".reconcile");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = report.generatedAt.replace(/[:.]/g, "-");
  const file = join(dir, `amphora-listing-${stamp}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });

  console.log(`${report.status} — ${file}`);
  for (const why of report.incompleteBecause) console.log(`  incomplete: ${why}`);
  if (report.matchSets) {
    const m = report.matchSets;
    console.log(
      `  listing: ${m.full.pages} page(s), ${m.full.records} records; matches page 1 ${m.page1.matches} → all ${m.full.matches} ` +
        `(+${m.added.length} added, ${m.changed.length} changed, ${m.withdrawn.length} withdrawn); ` +
        `conflicts +${m.conflictsAdded.length} / -${m.conflictsWithdrawn.length}`
    );
  }
  if (report.autoApprove) {
    const t = report.autoApprove.totals;
    console.log(`  auto-approve: ${t.evaluated} evaluated, ${t.gateYes} gate-yes, ${t.plannedLines} lines planned, ${t.forecastLines} in the capped forecast`);
  }
  if (report.sync) {
    console.log(`  sync: ${report.sync.changes.length} status change(s); emails ${JSON.stringify(report.sync.emailsByKind)}`);
  }
  if (report.shortfalls) {
    const s = report.shortfalls;
    console.log(`  shortfalls: ${s.wouldOpen.length} open, ${s.wouldReopen.length} reopen, ${s.wouldResolve.length} resolve, ${s.alertsDue.length} alert(s) due`);
  }
  console.log(`  times (ms): ${JSON.stringify(report.timingsMs)}`);
  if (report.status !== "COMPLETE") process.exitCode = 1;
}

/** Settles when the run is over; the smoke test awaits it. */
export const done = main().catch((error) => {
  console.error("reconcile-amphora-listing failed:", describeErrorWithStack(error));
  process.exitCode = 2;
});
