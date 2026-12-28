/**
 * F4-1 G1 — cutover: record the Amphora return id of every pre-lifecycle
 * submission a customer may still cancel (lib/server/backfillAmphoraReturnIds.ts).
 * F4-4a (S1): READ-ONLY. It lists what Amphora holds for each pre-lifecycle
 * submission; the census sheet (scripts/registration-ops.ts sheet) uses the
 * same read as its suggestion. A parcel is DECIDED only by `registration-ops
 * decide`, RECORDED by the cutover's import phase (`cutover-registrations
 * --phase import --write`) or, after the cutover, by `registration-ops
 * record`, and its payments bound by `registration-ops bind`
 * (lib/cutover/runbook.ts). --write is refused.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/backfill-amphora-return-ids.ts
 *
 * Reads Amphora (GET /returns by order name, then by id). Writes nothing:
 * each submission is printed as a suggestion, or under "FOR OPS" with why
 * none applies.
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({ options: { write: { type: "boolean", default: false } } });
  const { backfillAmphoraReturnIds } = await import("@/lib/server/backfillAmphoraReturnIds");
  // Its write capability, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const report = await backfillAmphoraReturnIds((orderId) => systemTarget(orderId, "backfill-amphora-return-ids"), {
    write: !!values.write,
  });

  const done = report.outcomes.filter((o) => o.kind !== "ops");
  const ops = report.outcomes.filter((o) => o.kind === "ops");
  console.log(`${report.candidates} pre-lifecycle submission(s) in scope.`);
  for (const o of done) {
    console.log(`  suggest  ${o.candidate.submissionId}  order ${o.candidate.orderId} (${o.candidate.orderName})  ${o.candidate.method}  → ${o.returnId}`);
  }
  if (ops.length > 0) {
    console.log(`\nFOR OPS — ${ops.length} submission(s) not written:`);
    for (const o of ops) {
      if (o.kind !== "ops") continue;
      console.log(`  ${o.candidate.submissionId}  order ${o.candidate.orderId} (${o.candidate.orderName ?? "no name"})  ${o.candidate.method}: ${o.why}`);
      for (const id of o.returnIds) console.log(`      ${id}`);
    }
  }
  if (!values.write) console.log("\nDRY: nothing written. Pass --write.");
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
