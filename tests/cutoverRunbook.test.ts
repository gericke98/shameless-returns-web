import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CUTOVER_RUNBOOK, DECLINED_LIST, F4_LAST_MIGRATION, f4Migrations, runbookMigrations, runbookProblems, type RunbookStep } from "@/lib/cutover/runbook";

// F4 cutover B6 (D1-A): the runbook is one complete dependency graph, checked
// against itself and against the migrations that ship (drizzle/).

const onDisk = readdirSync("drizzle").filter((f) => f.endsWith(".sql")).sort();
const stepAt = (id: string) => CUTOVER_RUNBOOK.findIndex((s) => s.kind === "step" && s.id === id);
const migrationAt = (file: string) => CUTOVER_RUNBOOK.findIndex((s) => s.kind === "migration" && s.file === file);

describe("the F4 cutover runbook (D1-A)", () => {
  it("holds against drizzle/ on disk: every F4 migration once, in file order; every need before; every `before` after", () => {
    expect(runbookProblems(onDisk)).toEqual([]);
    expect(runbookMigrations()).toEqual(f4Migrations(onDisk));
    expect(runbookMigrations().at(-1)).toBe(F4_LAST_MIGRATION);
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
    const last = migrationAt(F4_LAST_MIGRATION);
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

  it("finds an F4 migration on disk the runbook never applies", () => {
    expect(runbookProblems([...onDisk, "0030a_missed.sql"])[0]).toMatch(/drizzle\/ holds .*0030a_missed\.sql/);
  });

  it("leaves a migration written after the cutover (past F4_LAST_MIGRATION) out of the graph", () => {
    expect(runbookProblems([...onDisk, "0099_future.sql"])).toEqual([]);
    expect(f4Migrations([...onDisk, "0099_future.sql"])).not.toContain("0099_future.sql");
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
    expect(runbookProblems(onDisk, without)).toEqual([
      "stray-command needs 0016b_legacy_terms_approvals.sql, not applied before it",
      "activation-inventory needs 0016c_outbound_pickup.sql, not applied before it",
      "activation-inventory-final needs 0016c_outbound_pickup.sql, not applied before it",
    ]);
    const claims = CUTOVER_RUNBOOK.map((s) => (s.kind === "step" && s.id === "verify-0016b" ? { ...s, proves: [...s.proves!, "0018_parcel_registrations.sql"] } : s));
    expect(runbookProblems(onDisk, claims)).toEqual(["verify-0016b proves 0018_parcel_registrations.sql, which is not a migration applied before the runbook"]);
  });

  it("plan 2026-12-23 §5.4: main's 0016c is proven before 0017 and needed by BOTH activation inventories; the F4 sequence is unchanged", () => {
    const proof = CUTOVER_RUNBOOK[stepAt("verify-0016b")] as Extract<RunbookStep, { kind: "step" }>;
    expect(proof.proves).toEqual(["0016b_legacy_terms_approvals.sql", "0016c_outbound_pickup.sql"]);
    expect(proof.before).toBe("0017_return_lifecycle.sql");
    expect(migrationAt("0016c_outbound_pickup.sql")).toBe(-1);
    for (const id of ["activation-inventory", "activation-inventory-final"]) {
      expect((CUTOVER_RUNBOOK[stepAt(id)] as Extract<RunbookStep, { kind: "step" }>).needs).toContain("0016c_outbound_pickup.sql");
    }
    // Removing the 0016c proof leaves both activation steps unproven, by name.
    const unproven = CUTOVER_RUNBOOK.map((s) => (s.kind === "step" && s.id === "verify-0016b" ? { ...s, proves: ["0016b_legacy_terms_approvals.sql" as const] } : s));
    expect(runbookProblems(onDisk, unproven)).toEqual([
      "activation-inventory needs 0016c_outbound_pickup.sql, not applied before it",
      "activation-inventory-final needs 0016c_outbound_pickup.sql, not applied before it",
    ]);
  });

  it("the drain names the pickup writers, and the schedule is verified as one set with no assumed cron count", () => {
    const step = (id: string) => CUTOVER_RUNBOOK[stepAt(id)] as Extract<RunbookStep, { kind: "step" }>;
    const pause = step("pause");
    expect(pause.checks).toMatch(/pickup cron/);
    expect(pause.checks).toMatch(/Mac reader/);
    expect(pause.checks).toMatch(/pickup-admin/);
    const verify = step("verify-activation");
    expect(verify.runs).toMatch(/scripts\/f4-verify-schedule\.ts/);
    for (const s of CUTOVER_RUNBOOK) {
      expect(`${s.kind === "step" ? s.runs : ""} ${s.checks}`).not.toMatch(/\b(\d+|eight|nine|ten) crons\b/i);
    }
  });

  it("F-R4-1: carrier evidence is stored after the capture and before any decision, and re-read before verify", () => {
    const step = (id: string) => CUTOVER_RUNBOOK[stepAt(id)] as Extract<RunbookStep, { kind: "step" }>;
    expect(stepAt("import-evidence")).toBeLessThan(stepAt("carrier-evidence"));
    expect(stepAt("carrier-evidence")).toBeLessThan(stepAt("decide"));
    expect(step("carrier-evidence").runs).toMatch(/--phase carriers .*--observations <observations\.json> --write/);
    expect(step("evidence-drift").runs).toMatch(/--phase carriers --write .*then --phase verify/);
    expect(step("evidence-drift").checks).toMatch(/postcondition n empty/);
  });

  it("S3 = A: the declined list is input data pinned by its digest, checked live after the capture and again at the cutoff", () => {
    const step = (id: string) => CUTOVER_RUNBOOK[stepAt(id)] as Extract<RunbookStep, { kind: "step" }>;
    expect(stepAt("import-evidence")).toBeLessThan(stepAt("declined-returns"));
    expect(stepAt("declined-returns")).toBeLessThan(stepAt("decide"));
    expect(stepAt("import-record")).toBeLessThan(stepAt("evidence-drift"));
    const digest = createHash("sha256").update(readFileSync(DECLINED_LIST.file)).digest("hex");
    expect(DECLINED_LIST.sha256).toBe(digest);
    expect(step("declined-returns").runs).toContain(`--phase declined --list ${DECLINED_LIST.file} --sha256 ${digest}`);
    expect(step("evidence-drift").runs).toContain(`--phase declined-cutoff --list ${DECLINED_LIST.file} --sha256 ${digest}`);
    expect(step("evidence-drift").checks).toMatch(/not-disposed/);
  });

  it("F-R4-3: the pause freezes the Shopify admin for people and agents too, and resume records who released it", () => {
    const step = (id: string) => CUTOVER_RUNBOOK[stepAt(id)] as Extract<RunbookStep, { kind: "step" }>;
    const pause = step("pause");
    expect(pause.checks).toMatch(/no person, agent \(the shameless-agent session included\) or automation acts in the Shopify admin or the Admin API/);
    expect(pause.checks).toMatch(/acknowledg/);
    expect(pause.checks).toMatch(/rehearsals too/);
    expect(pause.aborts).toMatch(/stops the cutover at evidence-drift, where Santi decides it by hand \(R5-D2 = A\)/);
    const resume = step("resume");
    expect(resume.runs).toMatch(/release the Shopify freeze/);
    expect(resume.checks).toMatch(/who released the freeze/);
  });

  it("plan 2026-12-23 §5.7 (D2): the activation inventory states what revoking the standing approval does and does not do", () => {
    const step = CUTOVER_RUNBOOK[stepAt("activation-inventory")] as Extract<RunbookStep, { kind: "step" }>;
    expect(step.checks).toMatch(/sign an approved pickup version \(pickup-notice-proposals\) ONLY if it is meant to remain eligible/);
    expect(step.checks).toMatch(/stops automatic approval of FUTURE versions only/);
    // Codex review N2: the executable form (the script requires --by, and only --write revokes) and its check.
    expect(step.checks).toMatch(/scripts\/pickup-admin\.ts standing --revoke --by <operator> --write/);
    expect(step.checks).toMatch(/grant's id \(grant:<uuid>\) has left pickup-authorities \(P1\)/);
    expect(step.checks).toMatch(/versions already approved keep their approval and stay individually inventoried/);
    expect(step.checks).toMatch(/an unwanted approved version with no legitimate native disposition .* keeps resume blocked/);
    expect(step.checks).toMatch(/never the email switch, never fabricated evidence/);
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
