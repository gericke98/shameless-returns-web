import { parseArgs } from "node:util";

/**
 * R1-A6a: the ONE argument contract of scripts/reconcile-legacy.ts. The script
 * parses its argv here, and the cutover runbook's commands are tested against
 * this same parser (tests/reconcileArgs.test.ts), so a documented command that
 * the script would refuse fails a test instead of the cutover.
 *
 * Every invocation writes its classification CSV (`--out`). The residual
 * census population (`--population residual-census`) has two invocations:
 *   1. without --approve-file: classify, and with --write record the census
 *      (postcondition i's input);
 *   2. with --approve-file: the approvals of rows THAT census admits, on this
 *      run's fresh reads; with --write each group becomes one accepted legacy
 *      submission, admitted.
 */
export const RECONCILE_POPULATIONS = ["settled", "unrefunded-unowned", "residual-census"] as const;
export type ReconcilePopulation = (typeof RECONCILE_POPULATIONS)[number];

export type ReconcileArgs = {
  out: string;
  write: boolean;
  approveFile: string | null;
  replacementCensus: boolean;
  by: string | null;
  order: string | null;
  population: ReconcilePopulation;
};

export const RECONCILE_USAGE =
  "usage: --out <file.csv> [--population settled|unrefunded-unowned|residual-census] [--write] [--approve-file <csv>] [--by <name>] [--order <id>] [--census]";

export function parseReconcileLegacyArgs(args: readonly string[]): ReconcileArgs {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    options: {
      out: { type: "string" },
      write: { type: "boolean", default: false },
      "approve-file": { type: "string" },
      census: { type: "boolean", default: false },
      by: { type: "string" },
      order: { type: "string" },
      population: { type: "string", default: "settled" },
    },
  });
  const population = String(values.population);
  if (!(RECONCILE_POPULATIONS as readonly string[]).includes(population)) {
    throw new Error(`--population must be ${RECONCILE_POPULATIONS.join(", ")} (got ${population})`);
  }
  if (!values.out) throw new Error(RECONCILE_USAGE);
  if (values.census && (population !== "settled" || values["approve-file"])) {
    // --census is the replacement-order census, its own run: it classifies no line.
    throw new Error("--census (the replacement-order census) takes no --population and no --approve-file");
  }
  return {
    out: values.out,
    write: values.write === true,
    approveFile: values["approve-file"] ?? null,
    replacementCensus: values.census === true,
    by: values.by ?? null,
    order: values.order ?? null,
    population: population as ReconcilePopulation,
  };
}
