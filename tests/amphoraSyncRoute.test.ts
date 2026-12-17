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
  /** R1-A10: refreshRegistrations throws on this call (1-based), after the earlier pages committed. */
  refreshThrowsOnCall: null as number | null,
}));
// The executor is the lifecycle's (tests/effectDispatch.test.ts); here only who is started.
const parcelEffectsStarted = vi.hoisted(() => [] as string[]);
const startBudgets = vi.hoisted(() => [] as Array<{ remaining: number }>);
vi.mock("@/lib/lifecycle/dispatch", () => ({
  startParcelEffects: async (_mint: unknown, inserted: Array<{ effects: string[] }>, budget: { remaining(): number }) => {
    startBudgets.push({ remaining: budget.remaining() });
    for (const i of inserted) parcelEffectsStarted.push(...i.effects);
    return { started: 0, failed: 0, deferred: 0 };
  },
}));
vi.mock("@/lib/parcels/refresh", () => ({
  registrationsToRefresh: async (limit: number) => {
    if (world.listThrows) throw new Error("db down");
    return world.live.slice(0, limit);
  },
  refreshRegistrations: async (_job: unknown, ids: string[]) => {
    if (world.refreshThrowsOnCall === world.calls.length + 1) throw new Error("connection reset mid-page");
    world.calls.push([...ids]);
    return ids.map((id) => world.outcome(id));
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
  world.refreshThrowsOnCall = null;
  startBudgets.length = 0;
  parcelEffectsStarted.length = 0;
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
  const http503 = { kind: "http", status: 503, code: null, path: "/returns", page: 1, detail: "503", tenant: null };
  const outOfTime = { kind: "budget-exhausted", page: 1, detail: "the request ran into the deadline", tenant: null };
  const health = () => queued.filter((a) => a.dedupeKey.startsWith("evidence-incomplete:amphora-sync:"));

  it("every read failing: unreadable, alerted DURABLY once per UTC day with the ids and failure kinds", async () => {
    world.outcome = (id: string) => ({ kind: "unreadable", registrationId: id, orderId: "100", error: "503", failure: http503 });
    const body = await (await call()).json();
    expect(body.evidence).toMatchObject({ status: "unreadable", answered: 0, unattempted: [] });
    expect(body.evidence.missed).toEqual(ids(3).map((registrationId) => ({ registrationId, class: "provider-unreadable", failure: "http" })));
    const day = new Date().toISOString().slice(0, 10);
    expect(health().map((a) => a.dedupeKey)).toEqual([`evidence-incomplete:amphora-sync:amphora-registrations:unreadable:${day}`]);
    expect(health()[0].body).toContain("reg-000 [http]");
    expect(alerts).toEqual([]); // never the per-run direct send
  });

  it("some failing: partial, with what the answered reads committed", async () => {
    world.outcome = (id: string) =>
      id === "reg-000"
        ? { kind: "unreadable", registrationId: id, orderId: "100", error: "503", failure: http503 }
        : { kind: "refreshed", registrationId: id, orderId: "100", record: {}, decision: { status: null, tracking: null }, effects: [] };
    const body = await (await call()).json();
    expect(body.evidence).toMatchObject({ status: "partial", answered: 2, committed: { refreshed: 2, absent: 0, notWritten: 0, projected: 0 } });
    expect(health()).toHaveLength(1);
  });

  it("every read answering: complete, nothing alerted", async () => {
    const body = await (await call()).json();
    expect(body.evidence).toMatchObject({ status: "complete", answered: 3, missed: [], unattempted: [] });
    expect(health()).toEqual([]);
  });

  it("D8: a read the deadline cut is budget-exhausted, never 'unreadable'", async () => {
    world.outcome = (id: string) => ({ kind: "unreadable", registrationId: id, orderId: "100", error: "deadline", failure: outOfTime });
    const body = await (await call()).json();
    expect(body.evidence.status).toBe("budget-exhausted");
    expect(body.evidence.missed.every((m: any) => m.class === "budget-exhausted")).toBe(true);
    expect(health()[0].dedupeKey).toMatch(/:budget-exhausted:/);
  });

  it("D8: the route-wide deadline runs out mid-pagination — the next page is reported unattempted, and the report still goes out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      world.live = ids(120);
      const refresh = world.outcome;
      world.outcome = (id: string) => {
        // The first page spends the whole work budget.
        if (id === "reg-049") vi.setSystemTime(Date.now() + 60_000);
        return refresh(id);
      };
      const res = await call();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(world.calls.map((p) => p.length)).toEqual([50]);
      expect(body.budgetExhausted).toBe(true);
      expect(body.evidence).toMatchObject({ status: "partial", answered: 50, missed: [] });
      // At least the next page, by id (the route reads one more page of ids to name them).
      expect(body.evidence.unattempted).toEqual(ids(120).slice(50, 100));
      // P2: 70 remain, 50 are named — the report says it is a lower bound.
      expect(body.evidence.unattemptedComplete).toBe(false);
      expect(health()[0].body).toContain("at least 50 were not reached");
    } finally {
      vi.useRealTimers();
    }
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

});

describe("R1-A10: amphora-sync reports what it committed on every controlled exit", () => {
  it("a page that throws after earlier pages committed: their effects are started, the run is reported and alerted, then 500", async () => {
    world.live = ids(120);
    world.outcome = (id: string) => ({
      kind: "refreshed", registrationId: id, orderId: "100", record: { internal_status: "APROVED" },
      decision: { status: "APROVED", tracking: null, exception: undefined }, effects: [`eff-${id}`],
    });
    world.refreshThrowsOnCall = 2;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await call();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ error: "registration paging failed", refreshed: 50, changed: 50 });
      expect(body.detail).toContain("connection reset mid-page");
      // The first page's committed effects were still started.
      expect(parcelEffectsStarted).toEqual(ids(50).map((id) => `eff-${id}`));
      expect(queued.map((a) => a.dedupeKey)).toContainEqual(expect.stringMatching(/^amphora-sync-paging-failed:\d{4}-\d{2}-\d{2}$/));
    } finally {
      errors.mockRestore();
    }
  });

  it("the refresh pages stop at their share (40 s): the effect starts get the rest of the one budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      world.live = ids(120);
      const refresh = world.outcome;
      world.outcome = (id: string) => {
        // The first page spends 45 s: past the refresh share, inside the 50 s work budget.
        if (id === "reg-049") vi.setSystemTime(Date.now() + 45_000);
        return refresh(id);
      };
      const res = await call();
      expect(res.status).toBe(200);
      expect(world.calls.map((p) => p.length)).toEqual([50]);
      expect(startBudgets).toHaveLength(1);
      expect(startBudgets[0].remaining).toBeGreaterThan(0);
      expect(startBudgets[0].remaining).toBeLessThanOrEqual(5_000);
    } finally {
      vi.useRealTimers();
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

describe("P2: the unattempted listing says when it is complete", () => {
  const health = () => queued.filter((a) => a.dedupeKey.startsWith("evidence-incomplete:amphora-sync:"));
  it("the budget ends with exactly one page left: the listing is complete (no 'at least')", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      world.live = ids(100);
      const refresh = world.outcome;
      world.outcome = (id: string) => {
        if (id === "reg-049") vi.setSystemTime(Date.now() + 60_000);
        return refresh(id);
      };
      const body = await (await call()).json();
      expect(body.evidence.unattempted).toEqual(ids(100).slice(50, 100));
      expect(body.evidence.unattemptedComplete).toBe(true);
      expect(health()[0].body).toContain("; 0 did not answer and 50 were not reached");
    } finally {
      vi.useRealTimers();
    }
  });
});
