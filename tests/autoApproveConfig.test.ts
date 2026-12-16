import { describe, expect, it, vi } from "vitest";

// Review F3: one resolver for the cron, `?dry=1` and the reconciliation.

vi.mock("server-only", () => ({}));

import { autoApproveConfig } from "@/lib/server/autoApproveConfig";

describe("autoApproveConfig — the cron's semantics, shared", () => {
  it.each([
    [{}, { cap: 25, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "0", AUTO_APPROVE_GRACE_DAYS: "0" }, { cap: 0, graceDays: 0 }],
    [{ AUTO_APPROVE_GRACE_DAYS: "1.5" }, { cap: 25, graceDays: 1.5 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "3x" }, { cap: 25, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "  ", AUTO_APPROVE_GRACE_DAYS: "" }, { cap: 25, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "-1" }, { cap: 25, graceDays: 2 }],
    [{ AUTO_APPROVE_MAX_PER_RUN: "7" }, { cap: 7, graceDays: 2 }],
  ])("%j → %j", (env, expected) => {
    expect(autoApproveConfig(env)).toEqual(expected);
  });
});

