import { beforeEach, describe, expect, it, vi } from "vitest";

// The endpoint is PUBLIC — middleware.ts matches only /dashboard and /login, so
// the shared X-Secret is the only thing in front of it. These tests pin that it
// is enforced before any work happens, and that a redelivery cannot re-email a
// customer.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: (fn: unknown) => fn };
});

const ORDER: any = {
  id: "13194624794950",
  orderNumber: "#310972",
  email: "customer@example.com",
  shippingName: "Mário Lourenço",
  locale: "en",
  locator: null,
  returnStatus: null,
  products: [
    { action: "CAMBIO", title: "STAR AMALFI PANTS", new_variant_title: "Medium (40)" },
  ],
};

const found: { order: any } = { order: ORDER };
const writes: any[] = [];
const emails: any[] = [];
// Verify 2 #3: a transaction refused under the frozen member set.
const transactFail: { error: any } = { error: null };

const orderReads: string[] = [];
vi.mock("@/db/queries", () => ({
  getOrderById: async () => found.order,
  getOrderByIdFresh: async (id: string) => (orderReads.push(id), found.order),
  getOrderByNumber: async () => found.order,
  getOrderByNumberFresh: async () => found.order,
}));

// Gap b: the route resolves the return ONLY through the id a PARCEL stored
// (F4-4a: parcel_registrations.amphora_return_id → its order and members).
const stored = new Map<string, { submissionId: string; orderId: string; members?: string[] }>();
vi.mock("@/lib/server/amphoraReturnOf", () => ({
  registrationOfAmphoraReturn: async (id: string) => {
    const s = stored.get(id);
    return s ? { registrationId: `reg-${id}`, orderId: s.orderId, submissionIds: s.members ?? [s.submissionId] } : null;
  },
  // The pre-F10 lookup's semantics (a parcel of several members names no
  // single submission → null), kept only so a revert of the route is caught.
  shipmentOfAmphoraReturn: async (id: string) => {
    const s = stored.get(id);
    return s && (s.members ?? [s.submissionId]).length === 1 ? { submissionId: s.submissionId, orderId: s.orderId } : null;
  },
}));
// H3: Amphora's by-id read of an unstored return (the webhook body has no external_id).
const amphoraById: { records: Array<{ id: string; external_id: string | null }>; fail: Error | null; calls: string[][] } = {
  records: [],
  fail: null,
  calls: [],
};
vi.mock("@/lib/server/amphora", () => ({
  getAmphoraReturnsByIds: async (ids: string[]) => {
    amphoraById.calls.push([...ids]);
    if (amphoraById.fail) throw amphoraById.fail;
    return amphoraById.records.filter((r) => ids.includes(r.id));
  },
}));
const queued: Array<{ dedupeKey: string; subject: string; body: string }> = [];
vi.mock("@/lib/server/opsAlertOutbox", () => ({
  enqueueOpsAlert: async (a: any) => (queued.push(a), true),
}));

vi.mock("@/db/drizzle", async () => (await import("./support/drizzleMock")).drizzleModule(await (() => {
  const chain: any = {
    update: () => chain,
    set: (v: unknown) => {
      writes.push(v);
      return chain;
    },
    where: () => ({ getSQL: () => ({}) }),
  };
  return {
    default: chain,
    readQuery: async () => ({ rows: [] }),
    transact: async (statements: any[]) => {
      if (transactFail.error) throw transactFail.error;
      return statements.map(() => []);
    },
  };
})()));

// Mocked so an ops alert is not counted as a customer email: `alertOps` posts
// to the same Postmark endpoint the axios mock below captures.
const alerts: string[] = [];
vi.mock("@/lib/server/opsAlert", () => ({
  alertOps: async (subject: string) => {
    alerts.push(subject);
  },
}));

vi.mock("axios", () => ({
  default: {
    post: async (_url: string, body: any) => {
      emails.push(body);
      return { status: 200 };
    },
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

const TRACKING = {
  fulfillment_return: {
    id: "SHP 13194624794950",
    name: "#310972",
    internal_status: "APROVED",
    carrier: "UPS",
    carrier_number: "1Z999",
    carrier_url: "https://ups.com/1Z999",
  },
};

beforeEach(() => {
  writes.length = 0;
  emails.length = 0;
  alerts.length = 0;
  queued.length = 0;
  orderReads.length = 0;
  Object.assign(amphoraById, { records: [], fail: null, calls: [] });
  stored.clear();
  transactFail.error = null;
  stored.set("SHP 13194624794950", { submissionId: "sub-shp", orderId: ORDER.id });
  found.order = { ...ORDER };
  process.env.AMPHORA_WEBHOOK_SECRET = "s3cret";
  process.env.POSTMARK_SERVER_TOKEN = "test-token";
});

describe("POST /api/webhooks/amphora", () => {
  it("rejects a request with no secret", async () => {
    const res = await post(TRACKING);
    expect(res.status).toBe(401);
    expect(writes).toHaveLength(0);
    expect(emails).toHaveLength(0);
  });

  it("rejects a wrong secret", async () => {
    const res = await post(TRACKING, "wrong");
    expect(res.status).toBe(401);
    expect(writes).toHaveLength(0);
  });

  it("rejects a secret of a different length without throwing", async () => {
    // timingSafeEqual throws on a length mismatch — a crash here would be a 500,
    // and Amphora would retry a request we intend to reject.
    const res = await post(TRACKING, "much-longer-than-the-real-secret");
    expect(res.status).toBe(401);
  });

  it("refuses everything with a 503, logged, when the secret is not configured — not a 401", async () => {
    delete process.env.AMPHORA_WEBHOOK_SECRET;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await post(TRACKING, "s3cret");
      expect(res.status).toBe(503);
      expect(writes).toHaveLength(0);
      expect(emails).toHaveLength(0);
      expect(errors.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
        "Amphora not configured in this environment (missing AMPHORA_WEBHOOK_SECRET)"
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("needs only its own secret, not the outbound Amphora keys", async () => {
    delete process.env.AMPHORA_API_KEY;
    delete process.env.AMPHORA_TENANT_ID;
    expect((await post(TRACKING, "wrong")).status).toBe(401);
    expect((await post(TRACKING, "s3cret")).status).toBe(200);
  });

  it("persists tracking and emails the customer", async () => {
    const res = await post(TRACKING, "s3cret");
    expect(res.status).toBe(200);
    expect(writes[0]).toMatchObject({
      returnStatus: "APROVED",
      locator: "1Z999",
      carrier: "UPS",
    });
    expect(emails).toHaveLength(1);
    expect(emails[0].Subject).toBe("Your collection is scheduled");
    expect(emails[0].To).toBe("customer@example.com");
    // The exchange is a CAMBIO, so the replacement must be named.
    expect(emails[0].HtmlBody).toContain("STAR AMALFI PANTS — Medium (40)");
  });

  it("does nothing on a redelivery", async () => {
    found.order = { ...ORDER, returnStatus: "APROVED", locator: "1Z999" };
    const res = await post(TRACKING, "s3cret");
    expect(res.status).toBe(200);
    expect(writes).toHaveLength(0);
    expect(emails).toHaveLength(0);
  });

  it("returns 200 for an unstored return Amphora cannot find by id — logged and alerted as an orphan", async () => {
    stored.clear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await post(TRACKING, "s3cret");
      // A non-200 would make Amphora retry an unmatchable event forever.
      expect(res.status).toBe(200);
      expect(writes).toHaveLength(0);
      expect(emails).toHaveLength(0);
      expect(warn.mock.calls.join(" ")).toContain("orphan return SHP 13194624794950");
    } finally {
      warn.mockRestore();
    }
    expect(queued).toEqual([expect.objectContaining({ dedupeKey: "amphora-webhook-orphan:SHP 13194624794950" })]);
  });

  it("gap b: a `RET …` payload resolves to the order through the stored id", async () => {
    stored.clear();
    stored.set("RET 179614317731942304", { submissionId: "sub-ret", orderId: ORDER.id });
    const res = await post({ fulfillment_return: { ...TRACKING.fulfillment_return, id: "RET 179614317731942304", name: "#999999" } }, "s3cret");
    expect(res.status).toBe(200);
    expect(orderReads).toEqual([ORDER.id]);
    expect(writes[0]).toMatchObject({ returnStatus: "APROVED", locator: "1Z999" });
    expect(queued).toEqual([]);
  });

  it("gap b: an `SHP …` payload resolves only when a shipment stored that id — never by parsing the order id out of it, never by name", async () => {
    // Stored: resolved through the shipment.
    let res = await post(TRACKING, "s3cret");
    expect(res.status).toBe(200);
    expect(orderReads).toEqual([ORDER.id]);
    expect(writes).toHaveLength(1);

    // Not stored — although `SHP <id>` names a real order and its name matches: an orphan.
    writes.length = 0;
    orderReads.length = 0;
    stored.clear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      res = await post(TRACKING, "s3cret");
    } finally {
      warn.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(orderReads).toEqual([]);
    expect(writes).toHaveLength(0);
    expect(queued).toHaveLength(1);
  });

  it("H3: an unstored RET whose Amphora record carries our external_id → ops alert", async () => {
    stored.clear();
    amphoraById.records = [{ id: "RET 5", external_id: ORDER.id }];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await post({ fulfillment_return: { id: "RET 5", internal_status: "APROVED" } }, "s3cret")).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
    expect(amphoraById.calls).toEqual([["RET 5"]]);
    expect(writes).toHaveLength(0);
    expect(queued).toEqual([expect.objectContaining({ dedupeKey: "amphora-webhook-orphan:RET 5" })]);
    expect(queued[0].body).toContain(`carries our external_id ${ORDER.id}`);
  });

  it("H3: an unstored SHP shadow (external_id null) is Amphora's channel record → logged, no alert", async () => {
    stored.clear();
    amphoraById.records = [{ id: "SHP 13194624794950", external_id: null }];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await post(TRACKING, "s3cret")).status).toBe(200);
      expect(log.mock.calls.join(" ")).toContain("Amphora's own channel record");
    } finally {
      log.mockRestore();
    }
    expect(writes).toHaveLength(0);
    expect(emails).toHaveLength(0);
    expect(queued).toEqual([]);
  });

  it("H3: the by-id read fails → ops alert (an unknown id is never dropped)", async () => {
    stored.clear();
    amphoraById.fail = new Error("Amphora 503");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await post(TRACKING, "s3cret")).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
    expect(queued).toHaveLength(1);
    expect(queued[0].body).toContain("reading it from Amphora failed: Amphora 503");
  });

  // Codex F10: a parcel shared by two submissions (a legacy decision) is
  // ours. The old lookup named no single submission and called it an orphan.
  it("a SHARED parcel's status is applied to its order — never an orphan", async () => {
    stored.set("SHP 13194624794950", { submissionId: "sub-a", orderId: ORDER.id, members: ["sub-a", "sub-b"] });
    expect((await post(TRACKING, "s3cret")).status).toBe(200);
    expect(queued).toHaveLength(0);
    expect(writes).toHaveLength(1);
    expect(orderReads).toEqual([ORDER.id]);
  });

  it("verify 2 #3: a write refused because a member joined the parcel answers 503 — Amphora redelivers; nothing written, no email", async () => {
    stored.set("SHP 13194624794950", { submissionId: "sub-a", orderId: ORDER.id });
    transactFail.error = Object.assign(new Error("membership-changed"), { code: "RG001" });
    const res = await post(TRACKING, "s3cret");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ refused: "membership-changed" });
    expect(emails).toHaveLength(0);
  });

  it("a stored id whose order row is gone is an orphan too", async () => {
    found.order = null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await post(TRACKING, "s3cret")).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
    expect(writes).toHaveLength(0);
    expect(queued[0].body).toContain("parcel reg-SHP 13194624794950");
  });

  it("returns 400 for an unparseable body", async () => {
    const { POST } = await import("@/app/api/webhooks/amphora/route");
    const res = await POST(
      new Request("https://example.com/api/webhooks/amphora", {
        method: "POST",
        headers: { "X-Secret": "s3cret" },
        body: "not json",
      })
    );
    expect(res.status).toBe(400);
  });

  it("emails on arrival at the warehouse", async () => {
    found.order = { ...ORDER, returnStatus: "TRAVELLING", locator: "1Z999" };
    const res = await post(
      { fulfillment_return: { id: "SHP 13194624794950", internal_status: "RECEIVED" } },
      "s3cret"
    );
    expect(res.status).toBe(200);
    expect(emails).toHaveLength(1);
    expect(emails[0].Subject).toBe("We've received your return");
  });

  it("records an exception and now DOES email the customer", async () => {
    // Reversed deliberately on 2026-08-27, same decision as the identical
    // invariant in tests/amphoraWebhook.test.ts: an exception is the one
    // state where the customer may need to act, and staying quiet is how
    // #310664 sat stranded for three weeks while a log line repeated unread.
    //
    // The order carries a locator, because the milestone is now decided per
    // PARCEL rather than per status change — without a carrier number there is
    // nothing to record the milestone against and nothing to stop a flapping
    // status re-emailing. See the sibling test in tests/amphoraWebhook.test.ts,
    // which pins that gap explicitly.
    found.order = { ...ORDER, returnStatus: "TRAVELLING", locator: "1Z999" };
    const res = await post(
      { fulfillment_return: { id: "SHP 13194624794950", internal_status: "EXCEPTION" } },
      "s3cret"
    );
    expect(res.status).toBe(200);
    expect(writes[0]).toMatchObject({ returnStatus: "EXCEPTION" });
    expect(emails).toHaveLength(1);
    // And a human hears about it too — the customer being told there is a
    // problem is no use if nobody who can act on it knows.
    expect(alerts.join(" ")).toContain("TRACKING INCIDENT");
  });
});
