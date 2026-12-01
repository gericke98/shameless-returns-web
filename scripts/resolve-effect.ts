/**
 * F4 R3 — decide a return-lifecycle effect the lifecycle could not
 * (lib/lifecycle/resolveEffect.ts). Dry-run by default; --write to apply.
 * Every "RETURN EFFECT UNKNOWN" alert prints these lines with its effect id.
 *
 *   it happened (you found it at the provider):
 *     npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-effect.ts \
 *       --effect <id> --confirmed <provider id> --by <name> --evidence "<what you saw>" [--write]
 *   it did not happen and must not be retried:
 *     ... --effect <id> --rejected --by <name> --evidence "<what you saw>" [--write]
 *   it provably never happened — send it again:
 *     ... --effect <id> --redispatch --by <name> --evidence "<proof>" [--write]
 *
 * Correos labels cannot be cancelled and Shopify returns cannot be un-created:
 * --redispatch only with proof from the provider that nothing exists.
 */
import "dotenv/config";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";

async function main() {
  const { values } = parseArgs({
    options: {
      effect: { type: "string" },
      confirmed: { type: "string" },
      rejected: { type: "boolean", default: false },
      redispatch: { type: "boolean", default: false },
      by: { type: "string" },
      evidence: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const verbs = [values.confirmed !== undefined && "confirmed", values.rejected && "rejected", values.redispatch && "redispatch"].filter(Boolean);
  if (verbs.length !== 1) throw new Error("name exactly one of --confirmed <id>, --rejected or --redispatch");
  if (!values.effect) throw new Error("--effect <id> is required");
  const { resolveEffect } = await import("@/lib/lifecycle/resolveEffect");
  // Its write capability, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const by = values.by ?? userInfo().username;
  const evidence = values.evidence ?? "";
  const decision =
    verbs[0] === "confirmed"
      ? { verb: "confirmed" as const, externalId: values.confirmed ?? "", by, evidence }
      : { verb: verbs[0] as "rejected" | "redispatch", by, evidence };
  const out = await resolveEffect(systemTarget("resolve-effect"), values.effect, decision, { write: !!values.write });
  if (!out.ok) {
    console.log(`NOT written: ${out.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(out.summary);
  if (!out.written) console.log("DRY: nothing written. Pass --write.");
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
