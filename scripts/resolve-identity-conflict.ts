/**
 * F4 cutover B6 — an operator's decision on ONE provider identity conflict
 * (lib/server/identityConflicts.ts; drizzle/0032 + 0033), by its id only.
 * Dry run by default; --write to record. Every identity-conflict alert names
 * the conflict id.
 *
 *   the owner's binding as the conflict saw it (or unbound) is right:
 *     npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/resolve-identity-conflict.ts \
 *       --conflict <id> --binding-stands --by <you> --evidence "<what you saw at Amphora>" [--write]
 *   an UNBOUND stock hold: this one of the observed Amphora order ids is ours:
 *     ... --conflict <id> --bind <Amphora order id> --by <you> --evidence "<what you saw>" [--write]
 *   list the undecided conflicts:
 *     ... --list
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: {
      conflict: { type: "string" },
      "binding-stands": { type: "boolean", default: false },
      bind: { type: "string" },
      list: { type: "boolean", default: false },
      by: { type: "string" },
      evidence: { type: "string" },
      write: { type: "boolean", default: false },
    },
  });
  const { resolveIdentityConflict, undecidedConflicts } = await import("@/lib/server/identityConflicts");
  if (values.list) {
    const rows = await undecidedConflicts(1000);
    for (const r of rows) console.log(`${r.id}  ${r.kind.padEnd(9)} owner ${r.owner}  observed ${r.observedIds.join(", ")}`);
    console.log(`${rows.length} undecided conflict(s).`);
    return;
  }
  const verbs = [values["binding-stands"] && "binding-stands", values.bind !== undefined && "bind"].filter(Boolean);
  if (verbs.length !== 1 || !values.conflict) throw new Error("--conflict <id> and exactly one of --binding-stands or --bind <Amphora id>");
  const by = values.by ?? "";
  const evidence = values.evidence ?? "";
  const decision =
    verbs[0] === "bind" ? { verb: "bind" as const, providerId: values.bind ?? "", by, evidence } : { verb: "binding-stands" as const, by, evidence };
  // Its write capability, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const out = await resolveIdentityConflict(systemTarget("resolve-identity-conflict"), values.conflict, decision, {
    write: !!values.write,
    mintOrder: (orderId) => systemTarget(orderId, "resolve-identity-conflict"),
  });
  if (!out.ok) {
    console.log(`NOT written: ${out.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(out.summary);
  console.log(out.written ? "recorded." : "DRY: nothing written. Pass --write.");
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(describeErrorWithStack(e));
    process.exit(1);
  });
