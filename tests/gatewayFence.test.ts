import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { settlementDatabase } from "./support/settlementDb";
import { AMPHORA_ORDER, changeableSelf, pendingRecord, weekdayIn } from "./support/methodChangeFixture";

// cm-plan G2 + G2 REV 2 on the REAL migrations (PGlite), through the routes:
//   G2-1  GET …/collection-requests/confirmations/{id}: one attempt by its id
//         only, `bySha256` never `by`, readable after its request is invalidated;
//   G2-2  the key fence: POST …/commands/{id}/fence and
//         POST …/collection-requests/confirmations/{id}/fence make "no
//         decision under this key" a stored fact; a POST with a fenced key is
//         409 `fenced` and writes nothing; a fence over a stored decision
//         answers that decision (R2-1c: even one with no key row).
// The two-connection races are tests/gatewayFenceRaces.test.ts (PostgreSQL 16).

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const started = vi.hoisted(() => ({ effects: [] as string[] }));
vi.mock("@/lib/lifecycle/run", () => ({
  startEffectDispatch: async (_job: string, id: string) => (started.effects.push(id), { runId: "r" }),
  wakeLifecycleForChange: async () => null,
}));
const stripe = vi.hoisted(() => ({ created: 0 }));
vi.mock("@/lib/stripe", () => ({
  stripeClient: () => ({
    checkout: {
      sessions: {
        create: async (args: any, options?: { idempotencyKey?: string }) => {
          stripe.created += 1;
          return { id: `cs_${options?.idempotencyKey}`, url: `https://pay/cs_${options?.idempotencyKey}`, expires_at: args.expires_at, status: "open" };
        },
      },
    },
  }),
}));
const amphora = vi.hoisted(() => ({ returnReads: 0, ticketReads: 0 }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  getAmphoraReturnsByIds: async () => {
    amphora.returnReads += 1;
    return [pendingRecord("500")];
  },
  getAmphoraTickets: async () => {
    amphora.ticketReads += 1;
    return [
      {
        gap: TICKET,
        entity_id: AMPHORA_ORDER("500"),
        scope: "order",
        is_closed: false,
        messages: [{ date: STAMP, side: "amphora", user: "ops", message: "Recogida el 10/12" }],
      },
    ];
  },
}));
const minted = vi.hoisted(() => [] as Array<[string, string | undefined]>);
vi.mock("@/lib/server/identity", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/identity")>();
  return {
    ...real,
    systemTarget: ((a: string, job?: string) => {
      minted.push([a, job]);
      return (real.systemTarget as any)(a, job);
    }) as typeof real.systemTarget,
  };
});
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return env.db;
    },
    transact: (s: any[]) => env.transact(s),
    readQuery: (s: any) => env.readQuery(s),
  } as any)
);

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "500";
const SECRET = "g4teway";
const KEY = "dddddddd-0000-4000-8000-000000000001";
const ATTEMPT = "eeeeeeee-0000-4000-8000-000000000001";
const TICKET = `order ${AMPHORA_ORDER(ORDER)} API`;
const STAMP = "2026-12-04T10:15:00.123Z";
const BY = "shameless-agent";

beforeAll(async () => {
  process.env.NEXT_PUBLIC_APP_URL = "https://returns.test";
  process.env.AMPHORA_API_KEY = "amphora-key";
  process.env.AMPHORA_TENANT_ID = "Shameless";
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  process.env.GATEWAY_SECRET = SECRET;
  started.effects.length = 0;
  stripe.created = 0;
  amphora.returnReads = 0;
  amphora.ticketReads = 0;
  minted.length = 0;
});
afterEach(() => {
  delete process.env.GATEWAY_SECRET;
});

const auth = (authorization: string | null) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (authorization) headers.authorization = authorization;
  return headers;
};
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

// ── the routes ───────────────────────────────────────────────────────────────
const changeBody = (settlement: "deduct" | "pay-link" = "deduct") => ({
  method: "AMPHORA",
  pickupDate: weekdayIn(6),
  reason: "cannot reach a drop-off",
  idempotencyKey: KEY,
  expectedState: { method: "SELF", state: "accepted" },
  expected:
    settlement === "deduct"
      ? { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement, amountCents: 0 }
      : { agreementVersion: 0, oldChargedFeeCents: 0, newChargedFeeCents: 500, settlement, amountCents: 500 },
});
async function postChange(submissionId: string, b: unknown = changeBody(), authorization: string | null = `Bearer ${SECRET}`) {
  const { POST } = await import("@/app/api/returns/[submissionId]/change-method/route");
  return json(
    await POST(new Request(`https://x.test/api/returns/${submissionId}/change-method`, { method: "POST", headers: auth(authorization), body: JSON.stringify(b) }), {
      params: Promise.resolve({ submissionId }),
    })
  );
}
async function getCommand(id: string) {
  const { GET } = await import("@/app/api/returns/commands/[commandId]/route");
  return json(await GET(new Request(`https://x.test/api/returns/commands/${id}`, { headers: auth(`Bearer ${SECRET}`) }), { params: Promise.resolve({ commandId: id }) }));
}
async function fenceCommand(id: string, b: unknown = { by: BY }, authorization: string | null = `Bearer ${SECRET}`) {
  const { POST } = await import("@/app/api/returns/commands/[commandId]/fence/route");
  return json(
    await POST(new Request(`https://x.test/api/returns/commands/${id}/fence`, { method: "POST", headers: auth(authorization), body: typeof b === "string" ? b : JSON.stringify(b) }), {
      params: Promise.resolve({ commandId: id }),
    })
  );
}
const confirmBody = (over: Record<string, unknown> = {}) => ({ date: weekdayIn(7), amphoraTicketId: TICKET, messageStamp: STAMP, by: BY, idempotencyKey: ATTEMPT, ...over });
async function postConfirm(requestId: string, b: unknown = confirmBody()) {
  const { POST } = await import("@/app/api/returns/collection-requests/[requestId]/confirm/route");
  return json(
    await POST(new Request(`https://x.test/api/returns/collection-requests/${requestId}/confirm`, { method: "POST", headers: auth(`Bearer ${SECRET}`), body: JSON.stringify(b) }), {
      params: Promise.resolve({ requestId }),
    })
  );
}
async function getAttempt(id: string, authorization: string | null = `Bearer ${SECRET}`) {
  const { GET } = await import("@/app/api/returns/collection-requests/confirmations/[confirmationId]/route");
  return json(
    await GET(new Request(`https://x.test/api/returns/collection-requests/confirmations/${id}`, { headers: auth(authorization) }), {
      params: Promise.resolve({ confirmationId: id }),
    })
  );
}
async function fenceAttempt(id: string, b: unknown = { by: BY }, authorization: string | null = `Bearer ${SECRET}`) {
  const { POST } = await import("@/app/api/returns/collection-requests/confirmations/[confirmationId]/fence/route");
  return json(
    await POST(
      new Request(`https://x.test/api/returns/collection-requests/confirmations/${id}/fence`, { method: "POST", headers: auth(authorization), body: typeof b === "string" ? b : JSON.stringify(b) }),
      { params: Promise.resolve({ confirmationId: id }) }
    )
  );
}

// ── fixtures ────────────────────────────────────────────────────────────────
/** A method change committed by the real domain, its ask sent: its collection request is waiting for a date. */
async function requestAsked() {
  const fixture = await changeableSelf(q, ORDER);
  expect((await postChange(fixture.submissionId)).status).toBe(202);
  await q(`UPDATE method_changes SET state = 'approved' WHERE id = $1`, [KEY]);
  await q(`UPDATE method_changes SET state = 'ticket_sent', ticket_id = $2 WHERE id = $1`, [KEY, TICKET]);
  await q(`UPDATE return_submissions SET holder = NULL, holder_since = NULL, holder_method_change = NULL WHERE id = $1`, [fixture.submissionId]);
  const [req] = await q(`SELECT id FROM collection_requests WHERE method_change_id = $1`, [KEY]);
  await q(
    `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb, outcome_at = now()
      WHERE collection_request_id = $1 AND kind = 'amphora_pickup'`,
    [req.id]
  );
  await q(`UPDATE collection_requests SET state = 'asked', ticket_id = $2, asked_at = now() WHERE id = $1`, [req.id, TICKET]);
  amphora.returnReads = 0;
  started.effects.length = 0;
  return { ...fixture, requestId: String(req.id) };
}

/** Everything a decision could have written, counted. */
const footprint = async () => ({
  changes: (await q(`SELECT count(*)::int AS n FROM method_changes`))[0].n,
  payments: (await q(`SELECT count(*)::int AS n FROM submission_payments`))[0].n,
  effects: (await q(`SELECT count(*)::int AS n FROM shipment_effects`))[0].n,
  effectStates: await q(`SELECT id, state, collection_confirmation_id FROM shipment_effects ORDER BY id`),
  requests: await q(`SELECT id, state, confirmation_id FROM collection_requests ORDER BY id`),
  confirmations: (await q(`SELECT count(*)::int AS n FROM collection_confirmations`))[0].n,
  observations: (await q(`SELECT count(*)::int AS n FROM collection_observations`))[0].n,
  wakes: (await q(`SELECT count(*)::int AS n FROM lifecycle_wakes`))[0].n,
  submissions: await q(`SELECT id, return_method, admission_seq, holder FROM return_submissions ORDER BY id`),
});
const keys = () => q(`SELECT kind, id::text, fenced_by, fenced_at IS NOT NULL AS fenced FROM command_keys ORDER BY kind, id`);

describe("POST /api/returns/commands/{id}/fence (cm-plan G2-2)", () => {
  it.each(["deduct", "pay-link"] as const)(
    "fence then POST (%s): 409 fenced; nothing decided, charged, read or written — no change, payment, effect, wake or collection row",
    async (settlement) => {
      const { submissionId } = await changeableSelf(q, ORDER, { paid: settlement === "pay-link" });
      const before = await footprint();
      const fenced = await fenceCommand(KEY);
      expect(fenced).toEqual({ status: 200, body: { fenced: true, fencedAt: expect.any(String) } });
      expect(await keys()).toEqual([{ kind: "method-change", id: KEY, fenced_by: BY, fenced: true }]);

      expect(await postChange(submissionId, changeBody(settlement))).toEqual({ status: 409, body: { error: "fenced", commandId: KEY } });
      expect(await postChange(submissionId, changeBody(settlement))).toEqual({ status: 409, body: { error: "fenced", commandId: KEY } });
      expect(await footprint()).toEqual(before);
      expect(before.changes).toBe(0);
      expect(before.confirmations + before.observations + before.requests.length + before.wakes).toBe(0);
      expect(amphora.returnReads).toBe(0); // the pre-check answers before Amphora is read
      expect(stripe.created).toBe(0);
      expect(started.effects).toEqual([]);
      expect(await getCommand(KEY)).toEqual({ status: 404, body: { error: "command-not-found" } });
    }
  );

  it("a fenced key's replay: the same fence answers the same fencedAt, and writes nothing more", async () => {
    const first = await fenceCommand(KEY);
    const again = await fenceCommand(KEY, { by: "someone else" });
    expect(again).toEqual(first);
    expect(await keys()).toEqual([{ kind: "method-change", id: KEY, fenced_by: BY, fenced: true }]);
  });

  it("POST then fence: the stored command, exactly as its GET answers it; no fence written", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect((await postChange(submissionId)).status).toBe(202);
    const get = await getCommand(KEY);
    expect(get.status).toBe(200);
    expect(await fenceCommand(KEY)).toEqual({ status: 200, body: { fenced: false, command: get.body } });
    expect(await keys()).toEqual([{ kind: "method-change", id: KEY, fenced_by: null, fenced: false }]);
    // The command goes on as before: a replay answers it.
    expect(await postChange(submissionId)).toMatchObject({ status: 202, body: { commandId: KEY } });
  });

  it("a refused command is a decision too: the fence answers it", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    const b = changeBody();
    b.expectedState = { method: "SELF", state: "processing" };
    expect(await postChange(submissionId, b)).toMatchObject({ status: 409, body: { error: "refused", refusal: "state-changed" } });
    expect(await fenceCommand(KEY)).toMatchObject({ status: 200, body: { fenced: false, command: { commandId: KEY, state: "refused", refusal: "state-changed" } } });
  });

  it("R2-1c: a pre-existing command with NO key row (written before G2) — the fence answers the command, never fences", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect((await postChange(submissionId)).status).toBe(202);
    await q(`TRUNCATE command_keys`); // no claim: as if decided before the key existed
    const get = await getCommand(KEY);
    expect(await fenceCommand(KEY)).toEqual({ status: 200, body: { fenced: false, command: get.body } });
    expect(await keys()).toEqual([]);
  });

  it("R2-1b: 0028's backfill gives a pre-existing command its unfenced key; the fence then answers the command", async () => {
    const { submissionId } = await changeableSelf(q, ORDER);
    expect((await postChange(submissionId)).status).toBe(202);
    await q(`TRUNCATE command_keys`);
    await env.pg.exec(readFileSync("drizzle/0028_gateway_key_fences.sql", "utf8"));
    expect(await keys()).toEqual([{ kind: "method-change", id: KEY, fenced_by: null, fenced: false }]);
    const get = await getCommand(KEY);
    expect(await fenceCommand(KEY)).toEqual({ status: 200, body: { fenced: false, command: get.body } });
  });

  it("a claim with no decision cannot exist: if seen, 500 key-inconsistent and an ops alert — never a fence", async () => {
    await q(`INSERT INTO command_keys (kind, id) VALUES ('method-change', $1)`, [KEY]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await fenceCommand(KEY)).toEqual({ status: 500, body: { error: "key-inconsistent" } });
    errors.mockRestore();
    expect(await keys()).toEqual([{ kind: "method-change", id: KEY, fenced_by: null, fenced: false }]);
    expect(await q(`SELECT dedupe_key FROM ops_alerts`)).toEqual([{ dedupe_key: `gateway-key-inconsistent:method-change:${KEY}` }]);
  });

  it("mints the fence capability only after the gateway secret, as systemTarget('gateway-fence')", async () => {
    await fenceCommand(KEY);
    expect(minted).toEqual([["gateway-fence", undefined]]);
  });

  it.each([
    ["not JSON", "{"],
    ["no by", {}],
    ["a blank by", { by: "  " }],
    ["another field", { by: BY, reason: "x" }],
  ])("400 invalid: %s; nothing written", async (_name, b) => {
    const out = await fenceCommand(KEY, b);
    expect(out.status).toBe(400);
    expect(out.body.error).toBe("invalid");
    expect(await keys()).toEqual([]);
  });

  it.each([["k1"], ["DDDDDDDD-0000-4000-8000"], ["00000000-0000-0000-0000-00000000000g"]])("400 invalid: a key that is not a strict uuid (%s)", async (id) => {
    const out = await fenceCommand(id);
    expect(out).toEqual({ status: 400, body: { error: "invalid", detail: "commandId: must be a uuid" } });
    expect(await keys()).toEqual([]);
  });
});

describe("POST /api/returns/collection-requests/confirmations/{id}/fence (cm-plan G2-2)", () => {
  it("fence then confirm: 409 fenced; Amphora's tickets unread; no attempt, observation, confirmation, notice or change moved", async () => {
    const { requestId } = await requestAsked();
    const before = await footprint();
    expect(await fenceAttempt(ATTEMPT)).toEqual({ status: 200, body: { fenced: true, fencedAt: expect.any(String) } });
    expect(await postConfirm(requestId)).toEqual({ status: 409, body: { error: "fenced", confirmationId: ATTEMPT } });
    expect(await postConfirm(requestId)).toEqual({ status: 409, body: { error: "fenced", confirmationId: ATTEMPT } });
    expect(await footprint()).toEqual(before);
    expect(before.confirmations + before.observations).toBe(0);
    expect(amphora.ticketReads).toBe(0);
    expect(started.effects).toEqual([]);
    expect(await q(`SELECT state FROM method_changes WHERE id = $1`, [KEY])).toEqual([{ state: "ticket_sent" }]);
    expect(await getAttempt(ATTEMPT)).toEqual({ status: 404, body: { error: "confirmation-not-found" } });
  });

  it("the operator CLI's path (confirmCollection) refuses a fenced key too", async () => {
    const { requestId } = await requestAsked();
    await fenceAttempt(ATTEMPT);
    const { confirmCollection } = await import("@/lib/collection/confirm");
    const { systemTarget } = await import("@/lib/server/identity");
    expect(
      await confirmCollection((orderId) => systemTarget(orderId, "collection-confirm"), {
        confirmationId: ATTEMPT,
        requestId,
        request: { date: weekdayIn(7), ticketId: TICKET, messageStamp: STAMP, by: "santi" },
      })
    ).toEqual({ kind: "fenced", confirmationId: ATTEMPT });
    expect(await q(`SELECT count(*)::int AS n FROM collection_confirmations`)).toEqual([{ n: 0 }]);
  });

  it("confirm then fence: the stored attempt, exactly as its GET answers it", async () => {
    const { requestId } = await requestAsked();
    expect((await postConfirm(requestId)).status).toBe(200);
    const get = await getAttempt(ATTEMPT);
    expect(get.status).toBe(200);
    expect(await fenceAttempt(ATTEMPT)).toEqual({ status: 200, body: { fenced: false, attempt: get.body } });
    expect((await keys()).find((k) => k.kind === "collection-confirmation")).toEqual({ kind: "collection-confirmation", id: ATTEMPT, fenced_by: null, fenced: false });
  });

  it("R2-1c: a pre-existing attempt with NO key row — the fence answers the attempt; R2-1b: the backfill restores its unfenced key", async () => {
    const { requestId } = await requestAsked();
    expect((await postConfirm(requestId)).status).toBe(200);
    await q(`TRUNCATE command_keys`);
    const get = await getAttempt(ATTEMPT);
    expect(await fenceAttempt(ATTEMPT)).toEqual({ status: 200, body: { fenced: false, attempt: get.body } });
    expect(await keys()).toEqual([]);
    await env.pg.exec(readFileSync("drizzle/0028_gateway_key_fences.sql", "utf8"));
    expect(await keys()).toEqual([
      { kind: "collection-confirmation", id: ATTEMPT, fenced_by: null, fenced: false },
      { kind: "method-change", id: KEY, fenced_by: null, fenced: false },
    ]);
    expect(await fenceAttempt(ATTEMPT)).toEqual({ status: 200, body: { fenced: false, attempt: get.body } });
  });

  it("a fence of one kind does not fence the same id of the other kind", async () => {
    await fenceAttempt(KEY);
    const { submissionId } = await changeableSelf(q, ORDER);
    expect((await postChange(submissionId)).status).toBe(202);
  });

  it("400 invalid for a key that is not a uuid", async () => {
    expect(await fenceAttempt("k1")).toEqual({ status: 400, body: { error: "invalid", detail: "confirmationId: must be a uuid" } });
  });
});

describe("GET /api/returns/collection-requests/confirmations/{id} (cm-plan G2-1)", () => {
  it("the attempt by its id: outcome, the closed fields it sent, bySha256 (never by), createdAt", async () => {
    const { requestId } = await requestAsked();
    const date = weekdayIn(7);
    expect((await postConfirm(requestId, confirmBody({ date }))).status).toBe(200);
    const out = await getAttempt(ATTEMPT);
    expect(out).toEqual({
      status: 200,
      body: {
        confirmationId: ATTEMPT,
        requestId,
        outcome: "confirmed",
        refusal: null,
        date,
        ticketId: TICKET,
        messageStamp: STAMP,
        bySha256: createHash("sha256").update(BY, "utf8").digest("hex"),
        createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      },
    });
    expect(JSON.stringify(out.body)).not.toContain(BY);
  });

  it("bySha256 hashes the UTF-8 bytes of `by`, lowercase hex", async () => {
    const { requestId } = await requestAsked();
    const by = "Ana Núñez ✓";
    expect((await postConfirm(requestId, confirmBody({ by }))).status).toBe(200);
    const { body } = await getAttempt(ATTEMPT);
    expect(body.bySha256).toBe(createHash("sha256").update(Buffer.from(by, "utf8")).digest("hex"));
    expect(body.bySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a refused attempt: outcome refused with its refusal", async () => {
    const { requestId } = await requestAsked();
    expect((await postConfirm(requestId, confirmBody({ amphoraTicketId: "another ticket" }))).status).toBe(409);
    expect(await getAttempt(ATTEMPT)).toMatchObject({ status: 200, body: { outcome: "refused", refusal: "ticket-mismatch", ticketId: "another ticket" } });
  });

  it("stays readable after its request is invalidated (the parcel re-issued)", async () => {
    const { requestId } = await requestAsked();
    expect((await postConfirm(requestId)).status).toBe(200);
    const before = await getAttempt(ATTEMPT);
    // The reissue's own invalidation (lib/collection/outcomes.ts), as it runs under its locks.
    const { requestInvalidationStatement } = await import("@/lib/collection/outcomes");
    const { sql } = await import("drizzle-orm");
    await env.transact([requestInvalidationStatement(sql`c.id = ${requestId}::uuid`, "target-replaced")]);
    expect(await q(`SELECT state FROM collection_requests WHERE id = $1`, [requestId])).toEqual([{ state: "invalidated" }]);
    expect(await getAttempt(ATTEMPT)).toEqual(before);
  });

  it.each([["an unknown id", "eeeeeeee-0000-4000-8000-000000000009"], ["an id that is not a uuid", "k1"]])("404 confirmation-not-found: %s", async (_name, id) => {
    expect(await getAttempt(id)).toEqual({ status: 404, body: { error: "confirmation-not-found" } });
  });
});

describe("every new route's credential gate", () => {
  it.each([
    ["GET confirmation", (a: string | null) => getAttempt(ATTEMPT, a)],
    ["POST command fence", (a: string | null) => fenceCommand(KEY, { by: BY }, a)],
    ["POST confirmation fence", (a: string | null) => fenceAttempt(ATTEMPT, { by: BY }, a)],
  ])("%s: 401 with a wrong secret, 503 gateway-disabled without one; nothing minted or written", async (_name, call) => {
    expect(await call("Bearer nope")).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect(await call(null)).toEqual({ status: 401, body: { error: "unauthorized" } });
    delete process.env.GATEWAY_SECRET;
    expect(await call(`Bearer ${SECRET}`)).toEqual({ status: 503, body: { error: "gateway-disabled" } });
    expect(minted).toEqual([]);
    expect(await keys()).toEqual([]);
  });
});

describe("drizzle/0028 command_keys", () => {
  it("a key is immutable: no UPDATE, no DELETE", async () => {
    await q(`INSERT INTO command_keys (kind, id, fenced_at, fenced_by) VALUES ('method-change', $1, now(), 'x')`, [KEY]);
    await expect(q(`UPDATE command_keys SET fenced_by = 'y'`)).rejects.toThrow(/command_keys are immutable/);
    await expect(q(`DELETE FROM command_keys`)).rejects.toThrow(/command_keys are immutable/);
    expect(await keys()).toEqual([{ kind: "method-change", id: KEY, fenced_by: "x", fenced: true }]);
  });

  it.each([
    ["an unknown kind", `INSERT INTO command_keys (kind, id) VALUES ('cancel', '${KEY}')`],
    ["a fence time without who", `INSERT INTO command_keys (kind, id, fenced_at) VALUES ('method-change', '${KEY}', now())`],
    ["who without a fence time", `INSERT INTO command_keys (kind, id, fenced_by) VALUES ('method-change', '${KEY}', 'x')`],
    ["a blank who", `INSERT INTO command_keys (kind, id, fenced_at, fenced_by) VALUES ('method-change', '${KEY}', now(), '  ')`],
  ])("refuses %s", async (_name, statement) => {
    await expect(q(statement)).rejects.toThrow(/check constraint/);
  });
});

describe("the claim's RG001 mapping (R2-3)", () => {
  it("only the exact `fenced:<kind>:<id>` RG001 of THIS key is `fenced`; any other RG001 propagates", async () => {
    const { isFencedRefusal, fencedMessage } = await import("@/lib/gateway/commandKeys");
    const rg = (message: string) => Object.assign(new Error(message), { code: "RG001" });
    expect(fencedMessage("method-change", KEY.toUpperCase())).toBe(`fenced:method-change:${KEY}`);
    expect(isFencedRefusal(rg(`fenced:method-change:${KEY}`), "method-change", KEY)).toBe(true);
    expect(isFencedRefusal({ cause: rg(`fenced:method-change:${KEY}`) }, "method-change", KEY)).toBe(true);
    expect(isFencedRefusal(rg(`fenced:method-change:${ATTEMPT}`), "method-change", KEY)).toBe(false);
    expect(isFencedRefusal(rg(`fenced:collection-confirmation:${KEY}`), "method-change", KEY)).toBe(false);
    expect(isFencedRefusal(rg(`fenced:method-change:${KEY} `), "method-change", KEY)).toBe(false);
    expect(isFencedRefusal(rg(`method-change-commit-refused:${KEY}`), "method-change", KEY)).toBe(false);
    expect(isFencedRefusal(Object.assign(new Error(`fenced:method-change:${KEY}`), { code: "P0001" }), "method-change", KEY)).toBe(false);
  });

  it("a claim lives and dies with its transaction: another refusal in it (any other RG001) rolls the claim back and is not `fenced`", async () => {
    const { claimStatements, isFencedRefusal } = await import("@/lib/gateway/commandKeys");
    const { sql } = await import("drizzle-orm");
    const error = await env
      .transact([...claimStatements("method-change", KEY), sql`SELECT assert_true(false, ${"something-else"}) AS ok`])
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ message: "something-else" });
    expect(isFencedRefusal(error, "method-change", KEY)).toBe(false);
    expect(await keys()).toEqual([]);
  });
});
