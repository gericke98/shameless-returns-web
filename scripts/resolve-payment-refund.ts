/**
 * Change-method B1, R3-2 — a human's decision on a refund obligation the
 * ledger could not finish (lib/payments/refundLedger.ts). Dry-run by default;
 * --write to apply. Every REFUND UNKNOWN / REFUSED alert prints these lines
 * with its payment id.
 *
 *   Stripe shows the refund:        --payment <id> --confirmed <refund id> --by <you> --evidence "<what you saw>" [--write]
 *   Stripe shows none, and won't:   --payment <id> --rejected --by <you> --evidence "<what you saw>" [--write]
 *   proof it never reached Stripe:  --payment <id> --redispatch --by <you> --evidence "<proof>" [--write]
 *     (only past the send fence; the settlement-recovery cron then sends it once)
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-payment-refund.ts ...
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      payment: { type: "string" },
      confirmed: { type: "string" },
      rejected: { type: "boolean", default: false },
      redispatch: { type: "boolean", default: false },
      by: { type: "string" },
      evidence: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const verbs = [values.confirmed !== undefined && "confirmed", values.rejected && "rejected", values.redispatch && "redispatch"].filter(Boolean);
  if (verbs.length !== 1 || !values.payment) throw new Error("name --payment <id> and exactly one of --confirmed <refund id>, --rejected, --redispatch");
  const { resolvePaymentRefund } = await import("@/lib/payments/refundLedger");
  // Its write capability, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const out = await resolvePaymentRefund(
    systemTarget("resolve-payment-refund"),
    {
      paymentId: values.payment,
      verdict: verbs[0] as "confirmed" | "rejected" | "redispatch",
      externalId: values.confirmed ?? null,
      by: values.by ?? "",
      evidence: values.evidence ?? "",
    },
    { write: !!values.write }
  );
  console.log(out);
  if (out.startsWith("refused")) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
