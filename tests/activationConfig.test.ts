import { describe, expect, it, vi } from "vitest";

// R1-A11 (plan R2-9, R2-13, M14): the pre-arm report and verify-activation
// read ONE recorded activation configuration; the deployment and the signed
// report are checked against it. Cap 5, every knob set explicitly.

vi.mock("server-only", () => ({}));

import { activationProblems, F4_ACTIVATION_CAP, readActivationConfig } from "@/lib/cutover/activationConfig";

const RECORD = { AUTO_APPROVE_MAX_PER_RUN: "5", AUTO_APPROVE_GRACE_DAYS: "2" };

describe("the activation record", () => {
  it("is the approved cap, every knob set explicitly", () => {
    expect(F4_ACTIVATION_CAP).toBe(5);
    expect(readActivationConfig(RECORD)).toEqual({ ok: true, record: RECORD, config: { cap: 5, graceDays: 2 } });
  });

  it("refuses main's 25, a default, an invalid value or an unknown key", () => {
    expect(readActivationConfig({ ...RECORD, AUTO_APPROVE_MAX_PER_RUN: "25" })).toEqual({
      ok: false,
      problems: ["AUTO_APPROVE_MAX_PER_RUN is 25; the approved F4 activation cap is 5"],
    });
    expect(readActivationConfig({ AUTO_APPROVE_MAX_PER_RUN: "5" })).toMatchObject({
      ok: false,
      problems: ["AUTO_APPROVE_GRACE_DAYS is not recorded (a default is never the approved value)"],
    });
    expect(readActivationConfig({ ...RECORD, AUTO_APPROVE_MAX_PER_RUN: "5.5" })).toMatchObject({ ok: false });
    expect(readActivationConfig({ ...RECORD, AUTO_APPROVE_DRY: "1" })).toMatchObject({ ok: false, problems: ["unknown keys: AUTO_APPROVE_DRY"] });
    expect(readActivationConfig([RECORD])).toMatchObject({ ok: false });
  });
});

describe("pre-arm configuration equals the activated deployment's", () => {
  const recorded = { cap: 5, graceDays: 2 };

  it("agrees: the deployed env resolves to the record and the report was made under it", () => {
    expect(activationProblems(recorded, { ...RECORD, OTHER: "x" }, { config: recorded })).toEqual([]);
  });

  it("the CLI's inherited 25 (or a default) would have forecast another cap: the report is refused", () => {
    expect(activationProblems(recorded, RECORD, { config: { cap: 25, graceDays: 2 } })).toEqual([
      "the pre-arm report forecast cap 25, grace 2 days; recorded: cap 5, grace 2 days — regenerate it",
    ]);
    expect(activationProblems(recorded, RECORD, {})).toEqual(["the pre-arm report names no configuration: regenerate it with --config"]);
  });

  it("the deployment differs, or leaves a knob to its default: refused, either direction", () => {
    expect(activationProblems(recorded, { ...RECORD, AUTO_APPROVE_MAX_PER_RUN: "25" }, null)).toEqual([
      "deployed: cap 25, grace 2 days; recorded: cap 5, grace 2 days",
    ]);
    expect(activationProblems({ cap: 5, graceDays: 2 }, { AUTO_APPROVE_MAX_PER_RUN: "5" }, null)).toEqual([
      "deployed: AUTO_APPROVE_GRACE_DAYS is not set (the default would run, not the record)",
    ]);
    expect(activationProblems(recorded, { ...RECORD, AUTO_APPROVE_GRACE_DAYS: "-1" }, null)).toEqual([
      "deployed: AUTO_APPROVE_GRACE_DAYS=-1: a non-negative number",
    ]);
  });
});
