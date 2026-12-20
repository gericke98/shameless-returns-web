import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CUTOVER_RUNBOOK, runbookMigrations, runbookProblems, type RunbookStep } from "@/lib/cutover/runbook";

// F4 cutover B6 (D1-A): the runbook is one complete dependency graph, checked
// against itself and against the migrations that ship (drizzle/).

const onDisk = readdirSync("drizzle").filter((f) => f.endsWith(".sql")).sort();
const stepAt = (id: string) => CUTOVER_RUNBOOK.findIndex((s) => s.kind === "step" && s.id === id);
const migrationAt = (file: string) => CUTOVER_RUNBOOK.findIndex((s) => s.kind === "migration" && s.file === file);

describe("the F4 cutover runbook (D1-A)", () => {
  it("holds against drizzle/ on disk: every F4 migration once, in file order; every need before; every `before` after", () => {
    expect(runbookProblems(onDisk)).toEqual([]);
    expect(runbookMigrations()).toEqual(onDisk.filter((f) => f >= "0017"));
  });

  it("orders the D1 boundaries: stray gate before 0017, the import before 0019, bind after 0023, residuals and the backfill on the final schema", () => {
    expect(stepAt("stray-command")).toBeLessThan(stepAt("stray-gate"));
    expect(stepAt("stray-gate")).toBeLessThan(migrationAt("0017_return_lifecycle.sql"));
    expect(migrationAt("0018_parcel_registrations.sql")).toBeLessThan(stepAt("import-evidence"));
    expect(stepAt("import-record")).toBeLessThan(migrationAt("0019_parcel_registrations_validate.sql"));
    // Rev 5: capture, then decide, then record, then the cutoff check — all before 0019.
    expect(stepAt("import-evidence")).toBeLessThan(stepAt("decide"));
    expect(stepAt("decide")).toBeLessThan(stepAt("import-record"));
    expect(stepAt("import-record")).toBeLessThan(stepAt("evidence-drift"));
    expect(stepAt("evidence-drift")).toBeLessThan(migrationAt("0019_parcel_registrations_validate.sql"));
    const runs = (id: string) => (CUTOVER_RUNBOOK[stepAt(id)] as Extract<RunbookStep, { kind: "step" }>).runs;
    expect(runs("import-evidence")).toContain("--phase import");
    expect(runs("import-record")).toContain("--phase record --write");
    expect(runs("evidence-drift")).toContain("--phase verify");
    expect(stepAt("tracking-collisions")).toBeLessThan(migrationAt("0021_track17_auto_check.sql"));
    expect(migrationAt("0023_submission_payments.sql")).toBeLessThan(stepAt("payment-evidence"));
    expect(stepAt("bind")).toBeLessThan(migrationAt("0024_payment_refunds.sql"));
    expect(stepAt("drain-registration-commands")).toBeLessThan(migrationAt("0026_cancel_commands_and_collection.sql"));
    const last = migrationAt(onDisk.at(-1)!);
    for (const id of ["residual-decisions", "stock-backfill", "collection", "final-postconditions", "prearm-report"]) {
      expect(stepAt(id)).toBeGreaterThan(last);
    }
  });

  it("Rev 4 (A6b = B): the residual approvals' payments are bound right after them, before the final check and the activation gate", () => {
    expect(stepAt("residual-payments")).toBe(stepAt("residual-decisions") + 1);
    expect(stepAt("residual-payments")).toBeLessThan(stepAt("final-postconditions"));
    expect(stepAt("residual-payments")).toBeLessThan(stepAt("activation-inventory"));
    const step = CUTOVER_RUNBOOK[stepAt("residual-payments")] as Extract<RunbookStep, { kind: "step" }>;
    // The existing commands, in order: re-print the sheet, bind, the payments check.
    const at = (text: string) => step.runs.indexOf(text);
    expect(at("registration-ops.ts sheet --stage bind --out")).toBeGreaterThanOrEqual(0);
    expect(at("registration-ops.ts sheet --stage bind --out")).toBeLessThan(at("registration-ops.ts bind --file"));
    expect(at("registration-ops.ts bind --file")).toBeLessThan(at("cutover-registrations.ts --phase payments"));
    expect(step.runs).not.toMatch(/approve-file/);
  });

  it("Rev 4 (A7 = B): notification dispositions run after 0037 and before the final check and the activation gate", () => {
    expect(stepAt("notification-dispositions")).toBeGreaterThan(migrationAt("0037_notification_dispositions.sql"));
    expect(stepAt("notification-dispositions")).toBeLessThan(stepAt("final-postconditions"));
    expect(stepAt("notification-dispositions")).toBeLessThan(stepAt("activation-inventory"));
    const step = CUTOVER_RUNBOOK[stepAt("notification-dispositions")] as Extract<RunbookStep, { kind: "step" }>;
    // Rev 7.2 Q7: the notification disposition goes through the one decision contract.
    expect(step.runs).toMatch(/registration-ops\.ts dispose --decision/);
    expect(step.runs).not.toMatch(/dispose-notification/);
  });

  it("D4-A: the activation inventory runs after the last authorized writer and again immediately before resume", () => {
    const ids = CUTOVER_RUNBOOK.flatMap((s) => (s.kind === "step" ? [s.id] : []));
    expect(ids.slice(-5)).toEqual(["activation-inventory", "verify-activation", "deploy", "activation-inventory-final", "resume"]);
    for (const writer of ["residual-decisions", "residual-payments", "stock-backfill", "collection"]) {
      expect(stepAt(writer)).toBeLessThan(stepAt("activation-inventory"));
    }
  });

  it("every command step names the sha it runs, what it checks and what aborts it", () => {
    for (const s of CUTOVER_RUNBOOK) {
      expect(s.checks.trim()).not.toBe("");
      expect(s.aborts.trim()).not.toBe("");
      if (s.kind === "step") expect(["main@cutover", "f4@cutover", "none"]).toContain(s.sha);
    }
    // Main's stray command runs on main's code; everything after the pause on F4's.
    expect((CUTOVER_RUNBOOK[stepAt("stray-command")] as Extract<RunbookStep, { kind: "step" }>).sha).toBe("main@cutover");
    expect((CUTOVER_RUNBOOK[stepAt("stray-gate")] as Extract<RunbookStep, { kind: "step" }>).sha).toBe("f4@cutover");
  });

  it("finds a migration on disk the runbook never applies", () => {
    expect(runbookProblems([...onDisk, "0099_future.sql"])[0]).toMatch(/drizzle\/ holds .*0099_future\.sql/);
  });

  it("finds a step that reads a migration applied after it", () => {
    const steps = CUTOVER_RUNBOOK.map((s) =>
      s.kind === "step" && s.id === "import-record" ? { ...s, needs: [...s.needs, "0029_amphora_stock_holds.sql"] } : s
    );
    expect(runbookProblems(onDisk, steps)).toEqual(["import-record needs 0029_amphora_stock_holds.sql, not applied before it"]);
  });

  it("Codex r2 B8: a migration below 0017 counts only once a step PROVED it — its file name is no proof", () => {
    expect(stepAt("verify-0016a")).toBeLessThan(stepAt("verify-0016b"));
    expect(stepAt("verify-0016b")).toBeLessThan(stepAt("stray-command"));
    const without = CUTOVER_RUNBOOK.filter((s) => !(s.kind === "step" && s.id === "verify-0016b"));
    expect(runbookProblems(onDisk, without)).toEqual(["stray-command needs 0016b_legacy_terms_approvals.sql, not applied before it"]);
    const claims = CUTOVER_RUNBOOK.map((s) => (s.kind === "step" && s.id === "verify-0016b" ? { ...s, proves: [...s.proves!, "0018_parcel_registrations.sql"] } : s));
    expect(runbookProblems(onDisk, claims)).toEqual(["verify-0016b proves 0018_parcel_registrations.sql, which is not a migration applied before the runbook"]);
  });

  it("finds a step placed after the migration it must precede", () => {
    const i = stepAt("tracking-collisions");
    const moved = [...CUTOVER_RUNBOOK];
    const [step] = moved.splice(i, 1);
    moved.splice(migrationAt("0022_self_woken_attempt.sql"), 0, step); // now after 0021
    expect(runbookProblems(onDisk, moved)).toEqual(["tracking-collisions must precede 0021_track17_auto_check.sql, applied before it"]);
  });

  it("finds a `before` the runbook never applies", () => {
    const steps = CUTOVER_RUNBOOK.map((s) => (s.kind === "step" && s.id === "bind" ? { ...s, before: "0098_gone.sql" } : s));
    expect(runbookProblems(onDisk, steps)).toEqual(["bind must precede 0098_gone.sql, which the runbook never applies"]);
  });
});
