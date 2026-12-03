import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { pg16Available, startPg16 } from "./support/pg16";
import { seedSubmission, planFor } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vid, vsub } from "./support/verified";

// F4-4a R3-5 on two (and three) real connections: every writer takes the one
// lock order — submission → shipment(s) → registration → effect / command →
// ops rows. Each case HOLDS the first lock of the order on its own connection,
// starts the real writer, and probes (NOWAIT, a third connection) that the
// writer has taken NOTHING further down the order while it waits. A writer
// that grabbed a later lock first (the inversion Codex F6 found) fails the
// probe. Then the pairs run concurrently, both orders, and both must finish:
// no deadlock (40P01), whatever commits first.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
vi.mock("axios", () => ({ default: { post: async () => ({ status: 200 }) } }));
vi.mock("@/lib/server/opsAlert", () => ({ alertOps: async () => {} }));
let active: any;
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule({
    get default() {
      return active.db;
    },
    transact: (s: any[]) => active.transact(s),
    readQuery: (s: any) => active.readQuery(s),
  } as any)
);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!pg16Available)("R3-5 lock order on PostgreSQL 16", () => {
  let pg16: Awaited<ReturnType<typeof startPg16>>;
  beforeAll(async () => {
    pg16 = await startPg16();
    active = pg16;
  }, 60_000);
  afterAll(async () => {
    await pg16?.stop();
  });

  /** Is `table` row `id` free right now (a third connection, NOWAIT)? */
  async function free(table: string, id: string | number): Promise<boolean> {
    const c = await pg16.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE NOWAIT`, [id]);
      return true;
    } catch (error: any) {
      if (error?.code === "55P03") return false;
      throw error;
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }

  /**
   * Hold `table` row `id` on one connection, start `run`, and report which of
   * `probes` the writer had taken while it waited. The writer must still be
   * waiting at probe time (it waits on the held lock).
   */
  async function whileHeld(table: string, id: string, run: () => Promise<unknown>, probes: Array<[string, string | number]>) {
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    let settled = false;
    const p = run().finally(() => (settled = true));
    await wait(300);
    const waiting = !settled;
    const taken: string[] = [];
    for (const [t, i] of probes) if (!(await free(t, i))) taken.push(`${t}:${i}`);
    await holder.query("COMMIT");
    holder.release();
    const result = await p;
    return { waiting, taken, result };
  }

  async function seedWithEffect() {
    await pg16.reset();
    const s = await seedSubmission(pg16.pool as any, { lines: [line(1)] });
    const [{ id: shipmentId }] = (await pg16.pool.query(`SELECT id FROM return_shipments WHERE submission_id = $1`, [s.id])).rows;
    const [{ id: effectId }] = (
      await pg16.pool.query(
        `INSERT INTO shipment_effects (shipment_id, kind, seq, state) VALUES ($1, 'amphora_approve', 1, 'undispatched') RETURNING id`,
        [shipmentId]
      )
    ).rows;
    return { s, shipmentId: String(shipmentId), effectId: String(effectId) };
  }

  it("Codex F6: a terminal effect write takes the submission BEFORE the effect (no inversion against a claim)", async () => {
    const { terminalWrite, effectLocks } = await import("@/lib/lifecycle/effects");
    const { s, shipmentId, effectId } = await seedWithEffect();
    const out = await whileHeld(
      "return_submissions",
      s.id,
      () =>
        terminalWrite(
          sys,
          effectLocks({ submissionId: s.id, orderId: "100" }, shipmentId, effectId),
          sql`UPDATE shipment_effects SET last_error = 'refused-by-test' WHERE id = ${effectId} RETURNING id`,
          null
        ),
      [["shipment_effects", effectId], ["parcel_registrations", s.registrationId!]]
    );
    expect(out.waiting).toBe(true);
    expect(out.taken).toEqual([]);
    expect(out.result).toMatchObject({ changed: true });
  });

  it("the observer (recordReceivedCount) takes the parcel's submissions before the parcel", async () => {
    const { recordReceivedCount } = await import("@/lib/parcels/receipt");
    await pg16.reset();
    const s = await seedSubmission(pg16.pool as any, { lines: [line(1)], parcel: { received: "none" } });
    const ret = {
      id: `RET ${s.registrationId}`, internal_status: "RECEIVED", time_processed: "2026-10-17T09:05:00",
      items: [{ sku: "SKU-1", quantity: "1", quantity_received: "1" }],
    } as any;
    const out = await whileHeld("return_submissions", s.id, () => recordReceivedCount(sys as any, s.registrationId!, ret), [
      ["parcel_registrations", s.registrationId!],
    ]);
    expect(out.waiting).toBe(true);
    expect(out.taken).toEqual([]);
    expect(out.result).toMatchObject({ kind: "counted", recorded: true });
  });

  it("admission takes the submission before the parcel and the reservations", async () => {
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    await pg16.reset();
    const s = await seedSubmission(pg16.pool as any, { lines: [line(1)] });
    const plan = planFor(s);
    const out = await whileHeld(
      "return_submissions",
      s.id,
      () => insertAdmission(sys, { submissionId: s.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment }),
      [["parcel_registrations", s.registrationId!]]
    );
    expect(out.waiting).toBe(true);
    expect(out.taken).toEqual([]);
    expect(out.result).toMatchObject({ admitted: true });
  });

  it("a disposition takes the holder submission before the parcel and the row", async () => {
    const { disposeRow } = await import("@/lib/parcels/ops");
    await pg16.reset();
    const s = await seedSubmission(pg16.pool as any, { lines: [line(1)] });
    const out = await whileHeld(
      "return_submissions",
      s.id,
      () => disposeRow(sys, { productsorderId: 1, disposition: "paid-outside", by: "santi", evidence: "x" }, { write: true }),
      [["parcel_registrations", s.registrationId!], ["productsorder", 1]]
    );
    expect(out.waiting).toBe(true);
    expect(out.taken).toEqual([]);
    expect(out.result).toBe("refused: row-held-by-live-submission");
  });

  it("Codex F5: the customer's final cancel takes the submission before the shipment and the parcel", async () => {
    const { finishCancellation } = await import("@/lib/server/submissionScope");
    await pg16.reset();
    const s = await seedSubmission(pg16.pool as any, { lines: [line(1)] });
    await pg16.pool.query(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [s.id]);
    const [{ id: shipmentId }] = (await pg16.pool.query(`SELECT id FROM return_shipments WHERE submission_id = $1`, [s.id])).rows;
    const out = await whileHeld("return_submissions", s.id, () => finishCancellation(vid("100"), [vsub("100", s.id)]), [
      ["return_shipments", shipmentId],
      ["parcel_registrations", s.registrationId!],
    ]);
    expect(out.waiting).toBe(true);
    expect(out.taken).toEqual([]);
    expect((await pg16.pool.query(`SELECT state FROM parcel_registrations WHERE id = $1`, [s.registrationId])).rows).toEqual([
      { state: "cancelled" },
    ]);
  });

  it("Codex F4 + verify 2 #3: a member that joined while the cancel waited refuses that run (membership-changed); the next run includes it", async () => {
    const ops = await import("@/lib/parcels/ops");
    await pg16.reset();
    const a = await seedSubmission(pg16.pool as any, { lines: [line(1)] });
    const c = await seedSubmission(pg16.pool as any, { lines: [line(2)], parcel: false });
    const reg = a.registrationId!;
    const holder = await pg16.pool.connect();
    await holder.query("BEGIN");
    await holder.query(`SELECT 1 FROM return_submissions WHERE id = $1 FOR UPDATE`, [a.id]);
    const providers = {
      amphoraCancel: async () => ({ kind: "confirmed" as const }),
      shopifyCancel: async () => ({ ok: true }),
      refundFee: async () => ({ ok: true }),
      finish: async (orderId: string, ids: string[], commandId: string) =>
        (await import("@/lib/parcels/providers")).registrationCancelFinisher((id) => vid(id))(orderId, ids, commandId),
    };
    const p = ops.cancelRegistration(sys, { registrationId: reg, by: "santi" }, providers, { write: true });
    await wait(300);
    // C joins the parcel while the cancel waits for A.
    await holder.query(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
                        VALUES ($1, '100', $2, 'gid://shopify/Return/1', 'lifecycle')`, [reg, c.id]);
    await holder.query(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, '100', 'AMPHORA', $2)`, [c.id, reg]);
    await holder.query("COMMIT");
    holder.release();
    // The run froze {A}; C joined: refused, nothing claimed, never retried here.
    expect(await p).toMatch(/^refused: membership-changed/);
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM registration_commands`)).rows).toEqual([{ n: 0 }]);
    expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM return_submissions WHERE holder IS NOT NULL`)).rows).toEqual([{ n: 0 }]);
    // The NEXT invocation freezes {A, C} and cancels both.
    expect(await ops.cancelRegistration(sys, { registrationId: reg, by: "santi" }, providers, { write: true })).toMatch(/^cancelled parcel/);
    const [{ members }] = (await pg16.pool.query(`SELECT members FROM registration_commands`)).rows;
    expect([...members].sort()).toEqual([a.id, c.id].sort());
    // No member left accepted on a cancelled shipment.
    expect((await pg16.pool.query(`SELECT state FROM return_submissions WHERE id = $1`, [c.id])).rows).toEqual([{ state: "cancelled" }]);
  });

  it("verify 2 #3: a joining member is never locked out of order — the frozen run refuses WITHOUT touching it, once; the next run takes the new set", async () => {
    const ops = await import("@/lib/parcels/ops");
    await pg16.reset();
    const a = await seedSubmission(pg16.pool as any, { lines: [line(1)] });
    const c = await seedSubmission(pg16.pool as any, { lines: [line(2)], parcel: false });
    const reg = a.registrationId!;
    // Connection 1 holds A: the cancel freezes {A} and waits on it.
    const one = await pg16.pool.connect();
    await one.query("BEGIN");
    await one.query(`SELECT 1 FROM return_submissions WHERE id = $1 FOR UPDATE`, [a.id]);
    const providers = {
      amphoraCancel: async () => ({ kind: "confirmed" as const }),
      shopifyCancel: async () => ({ ok: true }),
      refundFee: async () => ({ ok: true }),
      finish: async (orderId: string, ids: string[], commandId: string) =>
        (await import("@/lib/parcels/providers")).registrationCancelFinisher((id) => vid(id))(orderId, ids, commandId),
    };
    const p = ops.cancelRegistration(sys, { registrationId: reg, by: "santi" }, providers, { write: true });
    await wait(300);
    // C joins the parcel; connection 2 queues on C's submission behind
    // connection 1's key-share and is granted it when connection 1 commits.
    await one.query(`INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
                     VALUES ($1, '100', $2, 'gid://shopify/Return/1', 'lifecycle')`, [reg, c.id]);
    await one.query(`INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1, '100', 'AMPHORA', $2)`, [c.id, reg]);
    const two = await pg16.pool.connect();
    await two.query("BEGIN");
    const twoHolds = two.query(`SELECT 1 FROM return_submissions WHERE id = $1 FOR UPDATE`, [c.id]);
    await wait(100);
    await one.query("COMMIT");
    one.release();
    await twoHolds;
    // The frozen run ends while C's submission is STILL held by connection 2:
    // it never asked for C (no out-of-order lock, no wait), and refused once.
    try {
      expect(await p).toMatch(/^refused: membership-changed/);
      expect((await pg16.pool.query(`SELECT count(*)::int AS n FROM registration_commands`)).rows).toEqual([{ n: 0 }]);
    } finally {
      await two.query("COMMIT");
      two.release();
    }
    // The next invocation succeeds with the new set.
    expect(await ops.cancelRegistration(sys, { registrationId: reg, by: "santi" }, providers, { write: true })).toMatch(/^cancelled parcel/);
    const [{ members }] = (await pg16.pool.query(`SELECT members FROM registration_commands`)).rows;
    expect([...members].sort()).toEqual([a.id, c.id].sort());
  });

  it("verify 2 #3: withFrozenMembers reads once and runs once — a membership refusal is returned, never retried", async () => {
    const { withFrozenMembers, MEMBERSHIP_CHANGED } = await import("@/lib/parcels/locks");
    let reads = 0;
    let runs = 0;
    const out = await withFrozenMembers(
      async () => (reads += 1, ["x"]),
      async () => {
        runs += 1;
        throw Object.assign(new Error(MEMBERSHIP_CHANGED), { code: "RG001" });
      }
    );
    expect(out).toEqual({ ok: false, refused: MEMBERSHIP_CHANGED });
    expect({ reads, runs }).toEqual({ reads: 1, runs: 1 });
  });

  it("observer vs admission vs a terminal effect write, concurrently, both orders: all finish, no deadlock", async () => {
    const { terminalWrite, effectLocks } = await import("@/lib/lifecycle/effects");
    const { recordReceivedCount } = await import("@/lib/parcels/receipt");
    const { insertAdmission } = await import("@/lib/settlement/ledger");
    for (let round = 0; round < 6; round += 1) {
      const { s, shipmentId, effectId } = await seedWithEffect();
      const ret = {
        id: `RET ${s.registrationId}`, internal_status: "RECEIVED", time_processed: "2026-10-17T09:05:00",
        items: [{ sku: "SKU-1", quantity: "1", quantity_received: "1" }],
      } as any;
      const plan = planFor(s);
      const writers = [
        () => recordReceivedCount(sys as any, s.registrationId!, ret),
        () => insertAdmission(sys, { submissionId: s.id, rows: [1], seenSeq: 0, ops: plan.ops, reverseFulfillment: plan.reverseFulfillment }),
        () =>
          terminalWrite(
            sys,
            effectLocks({ submissionId: s.id, orderId: "100" }, shipmentId, effectId),
            sql`UPDATE shipment_effects SET last_error = 'x' WHERE id = ${effectId} RETURNING id`,
            null
          ),
      ];
      const order = round % 2 === 0 ? writers : [...writers].reverse();
      const results = await Promise.allSettled(order.map((w) => w()));
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    }
  });

  it("observer vs the customer's final cancel, concurrently, both orders: both finish, no deadlock", async () => {
    const { recordReceivedCount } = await import("@/lib/parcels/receipt");
    const { finishCancellation } = await import("@/lib/server/submissionScope");
    for (let round = 0; round < 6; round += 1) {
      await pg16.reset();
      const s = await seedSubmission(pg16.pool as any, { lines: [line(1)], parcel: { received: "none" } });
      await pg16.pool.query(`UPDATE return_submissions SET holder = 'cancellation', holder_since = now() WHERE id = $1`, [s.id]);
      const ret = {
        id: `RET ${s.registrationId}`, internal_status: "RECEIVED", time_processed: "2026-10-17T09:05:00",
        items: [{ sku: "SKU-1", quantity: "1", quantity_received: "1" }],
      } as any;
      const writers = [
        () => recordReceivedCount(sys as any, s.registrationId!, ret),
        () => finishCancellation(vid("100"), [vsub("100", s.id)]),
      ];
      const order = round % 2 === 0 ? writers : [...writers].reverse();
      const results = await Promise.allSettled(order.map((w) => w()));
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    }
  });

  it("Codex F10: the webhook/sync writer takes the parcel's submissions before the parcel and the order row", async () => {
    const { applyReturnStatus } = await import("@/lib/server/amphoraStatusSync");
    process.env.POSTMARK_SERVER_TOKEN = "pm";
    await pg16.reset();
    await pg16.pool.query(`DELETE FROM orders`);
    await pg16.pool.query(`INSERT INTO orders (id, order_number, email, shipping_name, return_method) VALUES ('100', '#100', 'c@x.es', 'C', 'AMPHORA')`);
    const s = await seedSubmission(pg16.pool as any, { lines: [line(1)], parcel: { received: "none", method: "AMPHORA" } });
    const order = { id: "100", orderNumber: "#100", email: "c@x.es", shippingName: "C", returnMethod: "AMPHORA", returnStatus: null, locator: null } as any;
    const out = await whileHeld(
      "return_submissions",
      s.id,
      () => applyReturnStatus(vid("100"), order, { id: `RET ${s.registrationId}`, internal_status: "APROVED", carrier: "UPS", carrier_number: "1Z9" } as any),
      [["parcel_registrations", s.registrationId!], ["orders", "100"]]
    );
    expect(out.waiting).toBe(true);
    expect(out.taken).toEqual([]);
    expect((await pg16.pool.query(`SELECT status FROM parcel_registrations WHERE id = $1`, [s.registrationId])).rows).toEqual([{ status: "APROVED" }]);
  });
});
