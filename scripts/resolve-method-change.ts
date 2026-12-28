/**
 * Codex 283822e K7 — a human's decision on a method change whose pay link is
 * `unknown`: Stripe may have created its Checkout session, and its
 * idempotency key is past 24 h (lib/methodChange/payment.ts). Dry-run by
 * default; --write to apply. Every METHOD CHANGE PAY LINK UNKNOWN alert
 * prints these lines with its change id.
 *
 *   Stripe shows the session:   --change <id> --session <cs_…> --by <you> --evidence "<what you saw>" [--write]
 *     (read back: it must be this change's, EUR, the amount; attached, the reconcile applies a payment)
 *   Stripe shows none:          --change <id> --not-created --by <you> --evidence "<what you saw>" [--write]
 *     (the change fails `pay-link-not-created`; the return may be changed again)
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-method-change.ts ...
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      change: { type: "string" },
      session: { type: "string" },
      "not-created": { type: "boolean", default: false },
      by: { type: "string" },
      evidence: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const verbs = [values.session !== undefined && "session", values["not-created"] && "not-created"].filter(Boolean);
  if (verbs.length !== 1 || !values.change) throw new Error("name --change <id> and exactly one of --session <cs_…>, --not-created");
  const { resolveMethodChange } = await import("@/lib/methodChange/payment");
  const { systemTarget } = await import("@/lib/server/identity");
  const out = await resolveMethodChange(
    // The order's credential, minted here for the change's own order (F1 rule 4): the operator running it.
    (orderId) => systemTarget(orderId, "resolve-method-change"),
    {
      changeId: values.change,
      verdict: values.session !== undefined ? { kind: "session", sessionId: values.session } : { kind: "not-created" },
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
