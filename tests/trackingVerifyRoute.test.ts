import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /api/cron/tracking-verify (17track plan R4-5): closed without CRON_SECRET,
// one 60 s budget, each order's write capability minted at the route, and
// scheduled every 2 hours like the other crons (vercel.json).

const state = { calls: 0, throws: false, minted: [] as string[], budgetMs: 0 };
vi.mock("@/lib/track17Check", () => ({
  runTrack17Check: async (mint: (id: string) => unknown, budget: { remaining(): number }) => {
    state.calls += 1;
    if (state.throws) throw new Error("neon 402");
    mint("900");
    state.minted.push("900");
    state.budgetMs = budget.remaining();
    return { disabled: false, verified: ["a1"] };
  },
}));

async function call(headers: Record<string, string> = {}) {
  const { GET } = await import("@/app/api/cron/tracking-verify/route");
  return GET(new Request("https://x.test/api/cron/tracking-verify", { headers }));
}

beforeEach(() => {
  Object.assign(state, { calls: 0, throws: false, minted: [], budgetMs: 0 });
  process.env.CRON_SECRET = "s3cret";
});

describe("tracking-verify cron", () => {
  it("401s without the secret, and checks nothing", async () => {
    delete process.env.CRON_SECRET;
    expect((await call({ authorization: "Bearer anything" })).status).toBe(401);
    expect((await call({ authorization: "Bearer wrong" })).status).toBe(401);
    expect(state.calls).toBe(0);
  });

  it("runs the check within a 60 s budget and answers its report; a failure is a 500", async () => {
    const res = await call({ authorization: "Bearer s3cret" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ disabled: false, verified: ["a1"] });
    expect(state.budgetMs).toBeGreaterThan(55_000);
    expect(state.budgetMs).toBeLessThanOrEqual(60_000);
    state.throws = true;
    expect((await call({ authorization: "Bearer s3cret" })).status).toBe(500);
  });

  it("is scheduled every 2 hours", () => {
    const crons = JSON.parse(readFileSync("vercel.json", "utf8")).crons;
    expect(crons).toContainEqual({ path: "/api/cron/tracking-verify", schedule: "0 */2 * * *" });
  });
});
