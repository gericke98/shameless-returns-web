import { beforeEach, describe, expect, it, vi } from "vitest";

// The Amphora webhook is a TRIGGER (F4-3 §7, R1): authorised by its shared
// X-Secret, it refreshes the registration that STORES the payload's return id
// through the one writer of that registration's facts — the payload's status,
// carrier and number are never written. A refused refresh answers 503 so
// Amphora redelivers; an id no registration stores is an orphan (H3).

vi.mock("server-only", () => ({}));
const stored = new Map<string, { registrationId: string; orderId: string }>();
vi.mock("@/lib/server/amphoraReturnOf", () => ({
  registrationOfAmphoraReturn: async (id: string) => stored.get(id) ?? null,
}));
const refresh = vi.hoisted(() => ({ calls: [] as string[], outcome: { kind: "refreshed" } as any }));
vi.mock("@/lib/parcels/refresh", () => ({
  refreshRegistration: async (_job: unknown, id: string) => {
    refresh.calls.push(id);
    return { registrationId: id, orderId: "100", ...refresh.outcome };
  },
}));
const amphoraById = vi.hoisted(() => ({ records: [] as Array<{ id: string; external_id: string | null }>, fail: null as Error | null }));
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    if (amphoraById.fail) throw amphoraById.fail;
    return amphoraById.records.filter((r) => ids.includes(r.id));
  },
}));
const queued = vi.hoisted(() => [] as any[]);
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (alert: any) => {
    queued.push(alert);
  },
}));

async function post(body: unknown, secret?: string) {
  const { POST } = await import("@/app/api/webhooks/amphora/route");
  return POST(
    new Request("https://example.com/api/webhooks/amphora", {
      method: "POST",
      headers: secret ? { "X-Secret": secret } : {},
      body: JSON.stringify(body),
    })
  );
}

const REG = "7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a";
const PAYLOAD = {
  fulfillment_return: { id: "RET 5", name: "#310972", internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z999" },
};

beforeEach(() => {
  stored.clear();
  stored.set("RET 5", { registrationId: REG, orderId: "100" });
  refresh.calls.length = 0;
  refresh.outcome = { kind: "refreshed", effects: [] };
  amphoraById.records = [];
  amphoraById.fail = null;
  queued.length = 0;
  process.env.AMPHORA_WEBHOOK_SECRET = "s3cret";
});

describe("POST /api/webhooks/amphora — authorisation", () => {
  it("rejects no secret, a wrong one, and one of another length (401, nothing refreshed)", async () => {
    expect((await post(PAYLOAD)).status).toBe(401);
    expect((await post(PAYLOAD, "wrong")).status).toBe(401);
    expect((await post(PAYLOAD, "much-longer-than-the-real-secret")).status).toBe(401);
    expect(refresh.calls).toEqual([]);
  });

  it("refuses everything with a 503 when the secret is not configured — not a 401", async () => {
    delete process.env.AMPHORA_WEBHOOK_SECRET;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await post(PAYLOAD, "s3cret")).status).toBe(503);
      expect(refresh.calls).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it("400s a body that is not JSON or carries no fulfillment_return", async () => {
    const { POST } = await import("@/app/api/webhooks/amphora/route");
    const bad = await POST(new Request("https://x/", { method: "POST", headers: { "X-Secret": "s3cret" }, body: "{" }));
    expect(bad.status).toBe(400);
    expect((await post({}, "s3cret")).status).toBe(400);
  });
});

describe("POST /api/webhooks/amphora — a trigger for the registration's refresh", () => {
  it("refreshes the registration that stores the id; the payload's facts are not what is written", async () => {
    const res = await post(PAYLOAD, "s3cret");
    expect(res.status).toBe(200);
    expect(refresh.calls).toEqual([REG]);
  });

  it("a refused refresh (a newer write, a member joined, Amphora unreadable) answers 503 so Amphora redelivers", async () => {
    for (const kind of ["stale-observation", "membership-changed", "unreadable"]) {
      refresh.outcome = { kind, error: "x" };
      expect((await post(PAYLOAD, "s3cret")).status).toBe(503);
    }
  });

  it("a cancelled registration, or one Amphora no longer returns, is a 200 (redelivery changes nothing)", async () => {
    refresh.outcome = { kind: "not-refreshable", why: "registration is cancelled" };
    expect((await post(PAYLOAD, "s3cret")).status).toBe(200);
    refresh.outcome = { kind: "absent", amphoraReturnId: "RET 5" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await post(PAYLOAD, "s3cret")).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("POST /api/webhooks/amphora — orphans (H3)", () => {
  const orphan = (id: string) => ({ fulfillment_return: { ...PAYLOAD.fulfillment_return, id } });

  it("an id no registration stores is never refreshed — not by parsing `SHP <order id>`, not by name", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await post(orphan("SHP 13194624794950"), "s3cret");
      expect(res.status).toBe(200);
      expect(refresh.calls).toEqual([]);
      expect(queued).toEqual([expect.objectContaining({ dedupeKey: "amphora-webhook-orphan:SHP 13194624794950" })]);
    } finally {
      warn.mockRestore();
    }
  });

  it("an unstored record carrying our external_id alerts ops, naming it", async () => {
    amphoraById.records = [{ id: "RET 9", external_id: "100" }];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await post(orphan("RET 9"), "s3cret");
      expect(queued[0].body).toContain("carries our external_id 100");
    } finally {
      warn.mockRestore();
    }
  });

  it("Amphora's own channel record (external_id null) is logged, never alerted", async () => {
    amphoraById.records = [{ id: "SHP 1", external_id: null }];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await post(orphan("SHP 1"), "s3cret")).status).toBe(200);
      expect(queued).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});
