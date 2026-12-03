import { beforeEach, describe, expect, it, vi } from "vitest";

// The Correos tracking sweep (F4-3 T7b): PUBLIC route (middleware.ts matches
// only /dashboard and /login), so CRON_SECRET is the only thing in front of
// it, and an unset secret closes it. DRY by default. It reads Correos for
// every live parcel and RECORDS the milestone as the parcel's effect
// (lib/parcels/correosTracking.ts, on real SQL in tests/parcelEffects.test.ts);
// it sends nothing itself — it starts the executor after the commit.

const state = {
  parcels: [] as any[],
  status: {} as Record<string, { label: string; phase: string }>,
  lookupThrowsOn: null as string | null,
  record: (p: any, key: string): any => ({ kind: "inserted", effectId: `e-${p.registrationId}-${key}`, commandKey: key }),
};
const recorded: Array<{ registrationId: string; key: string }> = [];
const started: string[] = [];
const alerts: string[] = [];
const events: string[] = [];

vi.mock("@/lib/parcels/correosTracking", () => ({
  correosParcelsToTrack: async () => state.parcels,
  recordCorreosMilestone: async (_job: unknown, p: any, key: string) => {
    recorded.push({ registrationId: p.registrationId, key });
    events.push(`record:${p.registrationId}`);
    return state.record(p, key);
  },
}));
vi.mock("@/lib/lifecycle/dispatch", () => ({
  startParcelEffects: async (_mint: unknown, inserted: Array<{ effects: string[] }>) => {
    for (const i of inserted) started.push(...i.effects);
    events.push("start");
    return { started: started.length, failed: 0 };
  },
}));
vi.mock("@/lib/server/shipping", () => ({
  obtainLastStatus: async (loc: string) => {
    if (state.lookupThrowsOn === loc) throw new Error("correos down");
    return state.status[loc] ?? { label: "Sin información", phase: "sin_informacion" };
  },
}));
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string) => {
    alerts.push(subject);
  },
}));

const parcel = (id: string, locator: string) => ({ registrationId: `r${id}`, orderId: id, locator, carrier: "Correos" });

async function call(headers: Record<string, string> = { authorization: "Bearer s3cret" }, query = "") {
  const { GET } = await import("@/app/api/cron/tracking-sync/route");
  return GET(new Request(`https://x.test/api/cron/tracking-sync${query}`, { headers }));
}

beforeEach(() => {
  recorded.length = 0;
  started.length = 0;
  alerts.length = 0;
  events.length = 0;
  state.parcels = [parcel("1001", "PQ1")];
  state.status = { PQ1: { label: "Admitido", phase: "admitido" } };
  state.lookupThrowsOn = null;
  state.record = (p: any, key: string) => ({ kind: "inserted", effectId: `e-${p.registrationId}-${key}`, commandKey: key });
  process.env.CRON_SECRET = "s3cret";
  process.env.TRACKING_EMAILS_ENABLED = "true";
  delete process.env.TRACKING_MAX_EMAILS_PER_RUN;
});

describe("tracking-sync cron — authorisation", () => {
  it("401s when no secret is configured, rather than running open", async () => {
    delete process.env.CRON_SECRET;
    expect((await call({ authorization: "Bearer undefined" })).status).toBe(401);
    expect(recorded).toEqual([]);
  });
  it("401s on a wrong bearer or a missing header", async () => {
    expect((await call({ authorization: "Bearer nope" })).status).toBe(401);
    expect((await call({})).status).toBe(401);
    expect(recorded).toEqual([]);
  });
});

describe("tracking-sync cron — recording milestones", () => {
  it("records the parcel's milestone, then starts the executor after the commit", async () => {
    const body = await (await call()).json();
    expect(recorded).toEqual([{ registrationId: "r1001", key: "accepted" }]);
    expect(started).toEqual(["e-r1001-accepted"]);
    expect(events).toEqual(["record:r1001", "start"]);
    expect(body).toMatchObject({ notified: 1, mode: "live" });
  });

  it("records nothing for a parcel Correos cannot trace", async () => {
    state.status = {};
    await call();
    expect(recorded).toEqual([]);
  });

  it("starts nothing for a milestone already recorded (by either source)", async () => {
    state.record = (_p, key) => ({ kind: "exists", commandKey: key });
    const body = await (await call()).json();
    expect(started).toEqual([]);
    expect(body.notified).toBe(0);
  });

  it("counts a parcel that left live meanwhile as refused, and goes on", async () => {
    state.parcels = [parcel("1", "A"), parcel("2", "B")];
    state.status = { A: { label: "x", phase: "en_transito" }, B: { label: "y", phase: "entregado" } };
    state.record = (p, key) => (p.registrationId === "r1" ? { kind: "not-live" } : { kind: "inserted", effectId: "e2", commandKey: key });
    const body = await (await call()).json();
    expect(body).toMatchObject({ refused: 1, notified: 1 });
    expect(started).toEqual(["e2"]);
  });

  it("keeps going after one parcel's lookup throws", async () => {
    state.parcels = [parcel("1", "A"), parcel("2", "B")];
    state.status = { B: { label: "y", phase: "entregado" } };
    state.lookupThrowsOn = "A";
    await call();
    expect(recorded).toEqual([{ registrationId: "r2", key: "received" }]);
  });
});

describe("tracking-sync cron — dry runs", () => {
  it("is DRY when TRACKING_EMAILS_ENABLED is unset — a deploy alone records nothing", async () => {
    delete process.env.TRACKING_EMAILS_ENABLED;
    const body = await (await call()).json();
    expect(recorded).toEqual([]);
    expect(started).toEqual([]);
    expect(body).toMatchObject({ dry: true, mode: "dry", notified: 1 });
  });
  it("is DRY on any ?dry= value except 0/false", async () => {
    await call(undefined, "?dry=yes");
    expect(recorded).toEqual([]);
    await call(undefined, "?dry=0");
    expect(recorded).toHaveLength(1);
  });
});

describe("tracking-sync cron — cap and alerts", () => {
  const many = (n: number) => {
    state.parcels = Array.from({ length: n }, (_, i) => parcel(String(i), `L${i}`));
    state.status = Object.fromEntries(state.parcels.map((p) => [p.locator, { label: "x", phase: "admitido" }]));
  };
  it("stops at the per-run cap and says the run was truncated", async () => {
    many(5);
    process.env.TRACKING_MAX_EMAILS_PER_RUN = "2";
    const body = await (await call()).json();
    expect(recorded).toHaveLength(2);
    expect(body).toMatchObject({ capped: true, remaining: 3 });
    expect(alerts.some((a) => a.includes("TRACKING SWEEP TRUNCATED"))).toBe(true);
  });
  it("does not apply the cap to a dry run, but still reports it", async () => {
    many(5);
    process.env.TRACKING_MAX_EMAILS_PER_RUN = "2";
    delete process.env.TRACKING_EMAILS_ENABLED;
    const body = await (await call()).json();
    expect(body).toMatchObject({ capped: true, remaining: 0, notified: 5 });
    expect(alerts).toEqual([]);
  });
  it("alerts ops when more than half the lookups come back empty", async () => {
    many(12);
    state.status = {};
    await call();
    expect(alerts.some((a) => a.includes("TRACKING LOOKUPS FAILING"))).toBe(true);
  });
  it("does not call a small quiet run an outage", async () => {
    many(3);
    state.status = {};
    await call();
    expect(alerts).toEqual([]);
  });
});
