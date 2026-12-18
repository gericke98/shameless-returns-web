import { describe, expect, it, vi } from "vitest";

// Review F3: one resolver for the cron in every mode. F4 cutover D2-A: the
// cap is a non-negative INTEGER, and a value that is set but invalid is
// refused — never replaced by the default (5.5 must not become 25, nor
// admit six under `admitted < 5.5`).

vi.mock("server-only", () => ({}));

import { autoApproveConfig } from "@/lib/server/autoApproveConfig";

describe("autoApproveConfig — the cron's semantics, shared", () => {
  it.each([
    [{}, { cap: 25, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "0", AUTO_APPROVE_GRACE_DAYS: "0" }, { cap: 0, graceDays: 0 }],
    [{ AUTO_APPROVE_GRACE_DAYS: "1.5" }, { cap: 25, graceDays: 1.5 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "  ", AUTO_APPROVE_GRACE_DAYS: "" }, { cap: 25, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "7" }, { cap: 7, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: " 5 " }, { cap: 5, graceDays: 2 }],
  ])("%j → %j", (env, expected) => {
    expect(autoApproveConfig(env)).toEqual({ ok: true, config: expected });
  });

  it.each([
    [{ AUTO_APPROVE_MAX_PER_RUN: "5.5" }, "AUTO_APPROVE_MAX_PER_RUN"],
    [{ AUTO_APPROVE_MAX_PER_RUN: "-1" }, "AUTO_APPROVE_MAX_PER_RUN"],
    [{ AUTO_APPROVE_MAX_PER_RUN: "3x" }, "AUTO_APPROVE_MAX_PER_RUN"],
    [{ AUTO_APPROVE_MAX_PER_RUN: "Infinity" }, "AUTO_APPROVE_MAX_PER_RUN"],
    [{ AUTO_APPROVE_MAX_PER_RUN: "1e400" }, "AUTO_APPROVE_MAX_PER_RUN"],
    [{ AUTO_APPROVE_GRACE_DAYS: "-0.5" }, "AUTO_APPROVE_GRACE_DAYS"],
    [{ AUTO_APPROVE_GRACE_DAYS: "two" }, "AUTO_APPROVE_GRACE_DAYS"],
  ])("%j is refused, not defaulted", (env, name) => {
    const read = autoApproveConfig(env);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.invalid.map((k) => k.name)).toEqual([name]);
  });
});

describe("uncachedLegacyDeps", () => {
  it("reads the fee table through readFeeTable, never the cached getFeeTable, and the exact variants' facts", async () => {
    vi.resetModules();
    const fees = { getFeeTable: vi.fn(), readFeeTable: vi.fn() };
    vi.doMock("@/db/fees", () => fees);
    vi.doMock("@/db/drizzle", () => ({ default: {}, readQuery: vi.fn(), writeDb: vi.fn() }));
    const queries = { readVariantFacts: vi.fn() };
    vi.doMock("@/db/queries", () => queries);
    const legacy = await import("@/lib/settlement/legacy");
    expect(legacy.uncachedLegacyDeps).toEqual({ feeTable: fees.readFeeTable, variantFacts: queries.readVariantFacts });
    // D4 = A: admission values nothing, so there is no cached reader set left to pass.
    expect(legacy).not.toHaveProperty("appDeps");
  });
});
