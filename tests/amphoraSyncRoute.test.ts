import { beforeEach, describe, expect, it, vi } from "vitest";

// amphora-sync (F4-3 §7): refresh every live registration that stores an
// Amphora id, in pages of 50, least recently refreshed first, through the one
// writer of a registration's facts. Nothing is matched by order; the SHP
// matcher is gone. The refresh itself is tested on real SQL in
// tests/registrationRefresh*.test.ts — here, the paging, the budget and the
// alerts.

vi.mock("server-only", () => ({}));
const world = vi.hoisted(() => ({
  live: [] as string[],
  calls: [] as string[][],
  outcome: (id: string): any => ({ kind: "refreshed", registrationId: id, orderId: "100", record: { internal_status: "APROVED" }, decision: { status: null, tracking: null, exception: undefined }, effects: [] }),
  listThrows: false,
  sweepThrows: false,
}));
// The executor is the lifecycle's (tests/effectDispatch.test.ts); here only who is started.
const parcelEffectsStarted = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/lifecycle/dispatch", () => ({
  startParcelEffects: async (_mint: unknown, inserted: Array<{ effects: string[] }>) => {
    for (const i of inserted) parcelEffectsStarted.push(...i.effects);
    return { started: 0, failed: 0 };
  },
}));
vi.mock("@/lib/parcels/refresh", () => ({
  registrationsToRefresh: async (limit: number) => {
    if (world.listThrows) throw new Error("db down");
    return world.live.slice(0, limit);
  },
  refreshRegistrations: async (_job: unknown, ids: string[]) => {
    world.calls.push([...ids]);
    return ids.map((id) => world.outcome(id));
  },
}));
vi.mock("@/lib/server/selfReturnSweep", () => ({
  sweepSelfReturns: async () => {
    if (world.sweepThrows) throw new Error("sweep broke");
    return { reminded: 0, alerted: 0 };
  },
}));
const queued = vi.hoisted(() => [] as any[]);
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlerts: async (list: any[]) => {
    queued.push(...list);
    return { failed: 0 };
  },
}));
const emptyReport = () => ({ released: [] as string[], paid: [], unsettled: [], failed: [], budgetExhausted: false });
const abandon = vi.hoisted(() => ({ fn: null as any }));
vi.mock("@/lib/server/checkoutSettlement", () => ({ settleStaleProposals: (...args: any[]) => abandon.fn(...args) }));
const alerts = vi.hoisted(() => [] as Array<{ subject: string; body: string }>);
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string, body: string) => {
    alerts.push({ subject, body });
  },
}));

async function call(headers: Record<string, string> = { authorization: "Bearer s3cret" }) {
  const { GET } = await import("@/app/api/cron/amphora-sync/route");
  return GET(new Request("https://x.test/api/cron/amphora-sync", { headers }));
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => `reg-${String(i).padStart(3, "0")}`);

beforeEach(() => {
  world.live = ids(3);
  world.calls.length = 0;
  world.outcome = (id: string) => ({ kind: "refreshed", registrationId: id, orderId: "100", record: { internal_status: "APROVED" }, decision: { status: null, tracking: null, exception: undefined }, effects: [] });
  world.listThrows = false;
  world.sweepThrows = false;
  queued.length = 0;
  alerts.length = 0;
  abandon.fn = vi.fn(async () => emptyReport());
  process.env.CRON_SECRET = "s3cret";
});

describe("amphora-sync — authorisation", () => {
  it("401s without the cron secret, and refreshes nothing", async () => {
    expect((await call({ authorization: "Bearer wrong" })).status).toBe(401);
    delete process.env.CRON_SECRET;
    expect((await call()).status).toBe(401);
    expect(world.calls).toEqual([]);
  });
});

describe("amphora-sync — refresh every live registration", () => {
  it("in pages of 50, each registration once per run", async () => {
    world.live = ids(120);
    const body = await (await call()).json();
    expect(world.calls.map((p) => p.length)).toEqual([50, 50, 20]);
    expect(new Set(world.calls.flat()).size).toBe(120);
    expect(body).toMatchObject({ refreshed: 120, changed: 0, unreadable: 0 });
  });

  it("a registration whose write was refused is not re-read in the same run", async () => {
    world.outcome = (id: string) => ({ kind: "stale-observation", registrationId: id, orderId: "100" });
    const body = await (await call()).json();
    expect(world.calls).toEqual([ids(3)]);
    expect(body).toMatchObject({ refreshed: 0, stale: 3 });
  });

  it("a stored id Amphora does not return is queued for a human, once per parcel", async () => {
    const fine = world.outcome;
    world.outcome = (id: string) => (id === "reg-001" ? { kind: "absent", registrationId: id, orderId: "100", amphoraReturnId: "RET 1" } : fine(id));
    await call();
    expect(queued).toEqual([expect.objectContaining({ dedupeKey: "registration-absent:reg-001" })]);
  });
});

describe("amphora-sync — failures are not silent", () => {
  it("every read failing alerts ops; some failing does not", async () => {
    world.outcome = (id: string) => ({ kind: "unreadable", registrationId: id, orderId: "100", error: "503" });
    await call();
    expect(alerts.map((a) => a.subject)).toEqual(["[returns] AMPHORA SYNC FAILING — 3/3 parcels unreadable"]);

    alerts.length = 0;
    world.outcome = (id: string) =>
      id === "reg-000"
        ? { kind: "unreadable", registrationId: id, orderId: "100", error: "503" }
        : { kind: "refreshed", registrationId: id, orderId: "100", record: {}, decision: { status: null, tracking: null }, effects: [] };
    await call();
    expect(alerts).toEqual([]);
  });

  it("a registration list that cannot be read is a 500", async () => {
    world.listThrows = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await call()).status).toBe(500);
    } finally {
      errors.mockRestore();
    }
  });

  it("a broken self-return sweep alerts, after the refresh did its work", async () => {
    world.sweepThrows = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await call()).status).toBe(200);
      expect(alerts.map((a) => a.subject)).toEqual(["[returns] SELF-RETURN SWEEP FAILED — no reminders sent this run"]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("amphora-sync — stale proposals ride along", () => {
  it("settles them first, with its own deadline, and a failure there does not stop the refresh", async () => {
    abandon.fn = vi.fn(async () => ({ ...emptyReport(), released: ["s1"] }));
    const body = await (await call()).json();
    expect(abandon.fn).toHaveBeenCalledTimes(1);
    expect(abandon.fn.mock.calls[0][1].deadline).toBeGreaterThan(Date.now());
    expect(body.abandonedSubmissions).toBe(1);

    abandon.fn = vi.fn(async () => {
      throw new Error("db down");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await call()).status).toBe(200);
      expect(world.calls.length).toBeGreaterThan(1);
    } finally {
      errors.mockRestore();
    }
  });
});
