import { describe, expect, it } from "vitest";
import { CUTOVER_RUNBOOK } from "@/lib/cutover/runbook";
import { parseReconcileLegacyArgs } from "@/lib/settlement/reconcileArgs";

// R1-A6a: the runbook's reconcile-legacy commands go through the script's own
// argument parser (lib/settlement/reconcileArgs.ts, the one scripts/
// reconcile-legacy.ts parses its argv with). A documented command the script
// would refuse fails here, not during the cutover.

/** Every `scripts/reconcile-legacy.ts …` command a runbook step documents, placeholders filled. */
const documented = (): Array<{ step: string; argv: string[] }> =>
  CUTOVER_RUNBOOK.flatMap((s) =>
    s.kind !== "step"
      ? []
      : Array.from(s.runs.matchAll(/scripts\/reconcile-legacy\.ts ([^;]*)/g)).map((m) => ({
          step: s.id,
          argv: m[1]
            .trim()
            .split(/\s+/)
            .map((w) => w.replace(/^<(.+)>$/, "$1")),
        }))
  );

describe("R1-A6a: reconcile-legacy's runbook commands parse", () => {
  it("residual-decisions documents the census and the approval invocation, both accepted by the script's parser", () => {
    const cmds = documented().filter((c) => c.step === "residual-decisions");
    expect(cmds).toHaveLength(2);
    const [census, approve] = cmds.map((c) => parseReconcileLegacyArgs(c.argv));
    expect(census).toMatchObject({ population: "residual-census", write: true, approveFile: null, by: "name" });
    expect(census.out).toBeTruthy();
    expect(approve).toMatchObject({ population: "residual-census", write: true, approveFile: "approvals.csv", by: "name" });
    expect(approve.out).not.toBe(census.out);
  });

  it("every reconcile-legacy command anywhere in the runbook parses", () => {
    for (const c of documented()) expect(() => parseReconcileLegacyArgs(c.argv), c.step).not.toThrow();
  });

  it("refuses what the script cannot run: no --out, an unknown population or flag, --census mixed with a population", () => {
    expect(() => parseReconcileLegacyArgs(["--population", "residual-census", "--by", "x", "--write"])).toThrow(/usage: --out/);
    expect(() => parseReconcileLegacyArgs(["--out", "a.csv", "--population", "residuals"])).toThrow(/--population must be/);
    expect(() => parseReconcileLegacyArgs(["--out", "a.csv", "--wirte"])).toThrow();
    expect(() => parseReconcileLegacyArgs(["--out", "a.csv", "--census", "--population", "residual-census"])).toThrow(/--census/);
  });
});
