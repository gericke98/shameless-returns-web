import { describe, expect, it, vi } from "vitest";

// R1-A10: the parcel-effect starts are held to the caller's ONE budget. Once
// it is spent nothing more is started, and a start still pending when it ends
// is not awaited — each such effect is `deferred` to recovery (it is durable).

vi.mock("server-only", () => ({}));
vi.mock("@/db/drizzle", () => ({ readQuery: vi.fn(), writeDb: vi.fn(), default: {} }));
const starts = vi.hoisted(() => ({ calls: [] as string[], hang: new Set<string>(), fail: new Set<string>() }));
vi.mock("@/lib/lifecycle/run", () => ({
  startEffectDispatch: (_job: unknown, effectId: string) => {
    starts.calls.push(effectId);
    if (starts.fail.has(effectId)) return Promise.reject(new Error("workflow down"));
    if (starts.hang.has(effectId)) return new Promise(() => undefined);
    return Promise.resolve({ runId: `run-${effectId}` });
  },
}));

import { Budget } from "@/lib/budget";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";

const mint = (orderId: string) => orderId as any;
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

describe("R1-A10: startParcelEffects within the budget", () => {
  it("a spent budget starts nothing: every effect is deferred to recovery", async () => {
    starts.calls.length = 0;
    const q = quiet();
    try {
      const out = await startParcelEffects(mint, [{ orderId: "1", effects: ["a", "b"] }], Budget.of(0));
      expect(out).toEqual({ started: 0, failed: 0, deferred: 2 });
      expect(starts.calls).toEqual([]);
    } finally {
      q.mockRestore();
    }
  });

  it("a start that outlives the budget is not awaited; the rest are not made; it returns by the deadline", async () => {
    starts.calls.length = 0;
    starts.hang = new Set(["b"]);
    const q = quiet();
    try {
      const t0 = Date.now();
      const out = await startParcelEffects(mint, [{ orderId: "1", effects: ["a", "b", "c"] }], Budget.of(150));
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(out).toEqual({ started: 1, failed: 0, deferred: 2 });
      expect(starts.calls).toEqual(["a", "b"]);
    } finally {
      q.mockRestore();
      starts.hang = new Set();
    }
  });

  it("a failed start is counted failed (recovery's), the others still start", async () => {
    starts.calls.length = 0;
    starts.fail = new Set(["a"]);
    const q = quiet();
    try {
      expect(await startParcelEffects(mint, [{ orderId: "1", effects: ["a", "b"] }], Budget.of(10_000))).toEqual({ started: 1, failed: 1, deferred: 0 });
    } finally {
      q.mockRestore();
      starts.fail = new Set();
    }
  });
});
