// The flags of scripts/cancel-stray-submission.ts, and what each does. Kept
// out of the script so the whole command is testable: the script only mints
// its capability, wires the real Shopify and Amphora readers and prints.
//
// NOT "use server".
import { parseArgs } from "node:util";
import type { WriteCapability } from "@/lib/server/identity";
import { cancelStrays, describeList, describeOutcome, listStrays, type StrayProviders } from "./strayCancellation";

export type StrayCommandResult = { lines: string[]; exitCode: number };

const refuse = (reason: string): StrayCommandResult => ({ lines: [`NOT written: ${reason}`], exitCode: 1 });

export async function runStrayCommand(
  argv: readonly string[],
  deps: { job: WriteCapability; providers: StrayProviders }
): Promise<StrayCommandResult> {
  let values: { list?: boolean; order?: string; by?: string; evidence?: string; barrier?: string; write?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        list: { type: "boolean", default: false },
        order: { type: "string" },
        by: { type: "string" },
        evidence: { type: "string" },
        barrier: { type: "string" },
        write: { type: "boolean", default: false },
      },
    }));
  } catch (error: any) {
    return refuse(String(error?.message ?? error));
  }

  if (values.list) {
    if (values.write || values.order !== undefined) return refuse("--list is read-only: it takes neither --order nor --write");
    return { lines: describeList(await listStrays(deps.providers)), exitCode: 0 };
  }
  if (values.order === undefined) return refuse("name --list, or --order <id> --by <name> --evidence \"<why>\" [--write --barrier \"<…>\"]");

  const outcome = await cancelStrays(
    deps.job,
    values.order,
    // Never defaulted: who and why are the operator's to state (plan §4).
    { by: values.by ?? "", evidence: values.evidence ?? "", barrier: values.barrier ?? "" },
    { write: !!values.write },
    deps.providers
  );
  return describeOutcome(outcome);
}
