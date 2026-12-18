/**
 * W4 (plan 2026-12-15 rev 4.2 Q2 = A, rev 4.3, rev 4.6) — approve the terms of
 * ONE legacy basket D4 holds (`held: legacy-unapproved`), as an accepted
 * legacy submission with the terms Santi STATED (lib/settlement/
 * legacyTermsApproval.ts). The ledger then settles it on receipt via
 * auto-approve, or when an operator settles it (dashboard settle), like any
 * accepted submission. Reads Shopify (the return, the replacement variants)
 * and Stripe (every checkout session) — read-only. Dry-run by default: it
 * prints the terms and a `--terms <digest>`; `--write` needs that digest, and
 * refuses if anything it covers changed since. The D4 alert prints the line
 * to start from.
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/approve-legacy-terms.ts \
 *     --order <orders.id> --return <Shopify return id> \
 *     --pay <productsorder id>=<cents> [--pay …]            (one per row of the basket, every row) \
 *     [--funded <productsorder id>=<cents> … --stripe-session <cs_…> …]   (exchange rows only) \
 *     --evidence "<why these terms>" [--by <name>] [--terms <digest> --write]
 *
 * `--pay` is what the customer receives for that row, in the basket's tender,
 * final: no fee is deducted and no ×1.15 applied. An exchange row is fulfilled
 * with its stored replacement variant; it keeps returned − pay as its
 * replacement.
 */
import "dotenv/config";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      order: { type: "string" },
      return: { type: "string" },
      pay: { type: "string", multiple: true },
      funded: { type: "string", multiple: true },
      "stripe-session": { type: "string", multiple: true },
      evidence: { type: "string" },
      by: { type: "string" },
      terms: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const { approveLegacyTerms } = await import("@/lib/settlement/legacyTermsApproval");
  const { uncachedLegacyDeps } = await import("@/lib/settlement/legacy");
  const { listCheckoutSessions } = await import("@/lib/settlement/stripeSessions");
  // Its write capability, minted here (F1 spec §11, G2): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const job = systemTarget("approve-legacy-terms");
  const out = await approveLegacyTerms(
    job,
    {
      order: values.order,
      return: values.return,
      pay: values.pay,
      funded: values.funded,
      stripeSession: values["stripe-session"],
      evidence: values.evidence,
      by: values.by ?? userInfo().username,
      terms: values.terms,
    },
    {
      variantFacts: uncachedLegacyDeps.variantFacts,
      stripeSessions: () => listCheckoutSessions(async () => (await import("@/lib/stripe")).stripeClient()),
      reference: uncachedLegacyDeps,
    },
    { write: !!values.write }
  );
  for (const line of out.report) console.log(line);
  if (!out.ok) {
    console.log(`NOT written: ${out.reason}`);
    process.exitCode = 1;
    return;
  }
  if (out.kind === "dry") console.log("DRY: nothing written. Re-run with the --terms above and --write.");
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
