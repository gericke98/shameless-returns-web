/**
 * Whole-branch review P1-1/P1-2 — an operator's decision on ONE Amphora stock
 * hold (lib/stockHolds/resolve.ts), recorded with who, the evidence and when.
 * Dry run by default; --write to record.
 *
 *   Amphora refused our cancel; you cancelled (or settled) it there by hand:
 *     npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-stock-hold.ts \
 *       --hold <id> --cancelled-by-hand --by <you> --evidence "<what you did>" [--write]
 *   Amphora holds the order and we never read its id (an unknown hold):
 *     ... --hold <id> --attach --amphora-order-id <id> --by <you> --evidence "<what you saw>" [--write]
 *   Amphora holds NO order under our name:
 *     ... --hold <id> --nothing-at-amphora --by <you> --evidence "<what you saw>" [--write]
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      hold: { type: "string" },
      "cancelled-by-hand": { type: "boolean", default: false },
      attach: { type: "boolean", default: false },
      "nothing-at-amphora": { type: "boolean", default: false },
      "amphora-order-id": { type: "string" },
      by: { type: "string" },
      evidence: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const verbs = (["cancelled-by-hand", "attach", "nothing-at-amphora"] as const).filter((v) => values[v]);
  if (verbs.length !== 1 || !values.hold) throw new Error("--hold <id> and exactly one of --cancelled-by-hand, --attach, --nothing-at-amphora");
  const by = values.by ?? "";
  const evidence = values.evidence ?? "";
  const decision =
    verbs[0] === "attach"
      ? { verb: "attach" as const, amphoraOrderId: values["amphora-order-id"] ?? "", by, evidence }
      : { verb: verbs[0], by, evidence };
  const { resolveStockHold } = await import("@/lib/stockHolds/resolve");
  // Its write capability, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const out = await resolveStockHold(systemTarget("resolve-stock-hold"), values.hold, decision, { write: !!values.write });
  if (!out.ok) {
    console.log(`NOT written: ${out.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(out.summary);
  console.log(out.written ? `recorded: decision ${out.decisionId}` : "DRY: nothing written. Pass --write.");
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
