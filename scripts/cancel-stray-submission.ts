/**
 * Cancel the "strays" of one order: accepted submissions that never got a
 * Shopify return or a booking (lib/operator/strayCancellation.ts; plan
 * cancel-stray rev 1 → Coordinator decisions → REV 2 → REV 3).
 *
 * Writes ONLY each stray's submission (state cancelled, cancelled_by,
 * cancel_evidence, admission_seq + 1) and one ops_alerts row per stray, all of
 * the order's strays in one statement or none. Never orders, productsorder,
 * Shopify, Amphora, Stripe or email. Refuses (exit 1, nothing written) unless
 * every check holds: accepted and unowned, agreed, never charged, lane SELF,
 * no Shopify return recorded or holding its lines (REQUESTED/DECLINED/CANCELED
 * excepted), no settlement operation/hold/approval, its lines this order's and
 * unconfirmed, no booking/tracking marker on the order, and no Amphora return
 * bound to the order in a complete listing. It needs DATABASE_URL, the
 * Shopify keys (SHOPIFY_ADMIN_TOKEN, SHOPIFY_SHOP_URL) and the Amphora keys
 * (AMPHORA_API_KEY, AMPHORA_TENANT_ID): without them it refuses
 * shopify-unreadable / amphora-unreadable, never guesses.
 *
 * RUNBOOK — in this order. --write ONLY between steps 2 and 7: a customer
 * submit paused between its acceptance and Shopify's returnCreate looks
 * exactly like a stray, and only the barrier fences it.
 *
 *   0. Once, BEFORE this code is deployed: Santi applies the audit DDL with `!`
 *        psql "$DATABASE_URL" -X --set=ON_ERROR_STOP=on --single-transaction \
 *          -f drizzle/0016a_submission_cancel_audit.sql
 *      and checks it (2 rows):
 *        SELECT column_name FROM information_schema.columns
 *         WHERE table_name = 'return_submissions' AND column_name IN ('cancelled_by', 'cancel_evidence');
 *   1. PAUSE the Vercel project (the write barrier — F4 T9 cutover step 3). Note who paused it and when (UTC).
 *   2. DRAIN CHECK: the maximum function duration has passed since the pause, and per the Vercel logs:
 *      the crons are idle; the Stripe webhook is held by Stripe; the Amphora webhook is unregistered
 *      (verified); no script is running; no preview points at prod. Note what you checked.
 *   3. LIST (read-only):
 *        npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cancel-stray-submission.ts --list
 *   4. DRY RUN, for each order to cancel:
 *        npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cancel-stray-submission.ts \
 *          --order <shopify order id> --by <name> --evidence "<why: what failed, what was seen in Shopify>"
 *   5. WRITE, with the same --by/--evidence and the barrier evidence of steps 1–2:
 *        npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/cancel-stray-submission.ts \
 *          --order <shopify order id> --by <name> --evidence "<why>" \
 *          --barrier "<who paused, when (UTC); drain checked: …>" --write
 *   6. VERIFY: re-run step 5 (prints "already cancelled by <name>: <why>", exit 0); re-run step 3 (the
 *      order is gone from it); and read
 *        SELECT id, state, cancelled_by, cancel_evidence, admission_seq FROM return_submissions WHERE order_id = '<id>';
 *        SELECT dedupe_key, accepted_at FROM ops_alerts WHERE dedupe_key LIKE 'stray-cancelled:%' ORDER BY created_at DESC;
 *   7. UNPAUSE the project. A customer's REQUESTED Shopify return is still open: declining it and re-running
 *      the normal path are operator steps.
 *
 * F4 cutover: inside its barrier, step 3 must show zero unresolved rows (or a
 * named disposition for each) before 0017. F4 deletes this script, its lib and
 * their tests; it keeps 0016a and tests/strayCancelMigration.test.ts.
 */
import "dotenv/config";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { runStrayCommand } = await import("@/lib/operator/strayCommand");
  const { readOrderReturns } = await import("@/lib/operator/shopifyOrderReturns");
  const { readAmphoraReturnsSince } = await import("@/lib/server/amphoraListing");
  // Its write capability, minted here (F1 spec §11, G2): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const out = await runStrayCommand(process.argv.slice(2), {
    job: systemTarget("cancel-stray-submission"),
    providers: {
      orderReturns: (orderId) => readOrderReturns(orderId),
      amphoraReturnsSince: (since) => readAmphoraReturnsSince(since),
    },
  });
  for (const line of out.lines) console.log(line);
  process.exitCode = out.exitCode;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
