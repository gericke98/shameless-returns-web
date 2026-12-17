import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { processingSubmission } from "./support/lifecycleFixture";
import { weekdayIn } from "./support/methodChangeFixture";

// cm-plan N1 REV 2 R2-4 + REV 3 R3-b/R3-c on the REAL migrations (PGlite):
// the cutover of AMPHORA parcels registered before collection requests. The
// census lists them (read-only; the order id read back from Amphora); the
// approved census is applied under the parcel's locks, re-checking the
// target and collectibility; the parcel's existing notice keeps its identity
// and is bound to the request; a rerun changes nothing.

process.env.AMPHORA_API_KEY = "amphora-key";
process.env.AMPHORA_TENANT_ID = "Shameless";
process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";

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
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const sent = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock("@/lib/server/postmark", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/postmark")>()),
  sendPostmark: async (m: any) => (sent.messages.push(m), { kind: "accepted", messageId: `pm-${sent.messages.length}` }),
}));
// D5-A: every Workflow start an apply could make is recorded — there must be none.
const launched = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => (launched.ids.push(effectId), { runId: `run-${effectId}` }),
}));

import { applyCollectionCutover, collectionCensus, verifyCollectionApply, type CensusEntry } from "@/lib/collection/cutover";
import { confirmCollection } from "@/lib/collection/confirm";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { resolveEffect } from "@/lib/lifecycle/resolveEffect";
import { claimForCancellation } from "@/lib/server/submissionScope";
import { systemTarget } from "@/lib/server/identity";
import { vsub } from "./support/verified";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "700";
const SHP = "SHP 700";
const mint = (orderId: string) => systemTarget(orderId, "test");
const started = launched.ids;
const reads: string[][] = [];
const amphora = (over: Record<string, unknown> = {}) => async (ids: readonly string[]) => {
  reads.push([...ids]);
  return ids.map((id) => ({ id, order_id: SHP, internal_status: "APROVED", ...over }));
};

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  started.length = 0;
  reads.length = 0;
  sent.messages.length = 0;
});

/** An AMPHORA parcel registered and approved by the pre-N1 code: no recorded order id, no request. */
async function preN1Parcel(method: "AMPHORA" | "CORREOS" | "SELF" = "AMPHORA", orderId = ORDER) {
  const { sub, shipmentId } = await processingSubmission(q, orderId, method);
  await q(
    `UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb,
            dispatched_at = now(), outcome_at = now() WHERE shipment_id = $1 AND seq IS NOT NULL`,
    [shipmentId]
  );
  const [sh] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [shipmentId]);
  const registrationId = String(sh.registration_id);
  await q(`UPDATE parcel_registrations SET amphora_return_id = $2, status = 'APROVED', amphora_order_id = NULL WHERE id = $1`, [registrationId, `RET ${orderId}1`]);
  // Shopify confirmed it (as the lifecycle and Shopify would have written).
  await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now(), shopify_return_id = 'gid://shopify/Return/9' WHERE id = $1`, [sub.id]);
  await q(`UPDATE submission_lines SET submission_state = 'accepted' WHERE submission_id = $1`, [sub.id]);
  return { submissionId: String(sub.id), shipmentId, registrationId };
}
/** The parcel's pre-N1 `milestone:collection` row, in `state` with the facts that state carries (0020 CHECKs). */
const notice = async (registrationId: string, state: "undispatched" | "historical" | "unknown") =>
  String(
    (
      await q(
        `INSERT INTO shipment_effects (registration_id, order_id, kind, command_key, state, outcome_at, evidence, claim_token, dispatched_at, request)
         VALUES ($1, $2, 'notify', 'milestone:collection', $3,
                 CASE WHEN $3 = 'undispatched' THEN NULL ELSE now() - interval '2 days' END,
                 CASE WHEN $3 = 'historical' THEN '{"cutover":"sent before the lifecycle"}'::jsonb END,
                 CASE WHEN $3 = 'unknown' THEN gen_random_uuid() END,
                 CASE WHEN $3 = 'unknown' THEN now() - interval '2 days' END,
                 CASE WHEN $3 = 'unknown' THEN '{}'::jsonb END)
         RETURNING id`,
        [registrationId, ORDER, state]
      )
    )[0].id
  );
const requests = () => q(`SELECT id, registration_id, owner, state FROM collection_requests`);
const effectRow = async (id: string) => (await q(`SELECT state, collection_request_id, collection_confirmation_id FROM shipment_effects WHERE id = $1`, [id]))[0];
const apply = (census: CensusEntry[]) => applyCollectionCutover(mint, census);

describe("the census (read-only)", () => {
  it("lists live AMPHORA parcels past approve and not received with no request, reading their order id back from Amphora; writes nothing", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(amphora());
    expect(reads).toEqual([[`RET ${ORDER}1`]]);
    expect(census).toEqual([
      expect.objectContaining({ registrationId, orderId: ORDER, amphoraReturnId: `RET ${ORDER}1`, amphoraOrderId: SHP, disposition: "plan", reason: null, notice: null }),
    ]);
    expect(await q(`SELECT amphora_order_id FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ amphora_order_id: null }]);
    expect(await requests()).toEqual([]);
  });

  it("skips what cannot be collected or named: moving (TRAVELLING), or no order id in Amphora's read-back", async () => {
    const a = await preN1Parcel();
    await q(`UPDATE parcel_registrations SET status = 'TRAVELLING' WHERE id = $1`, [a.registrationId]);
    expect(await collectionCensus(amphora())).toEqual([expect.objectContaining({ disposition: "skip", reason: expect.stringMatching(/^not-collectible/) })]);
    await q(`UPDATE parcel_registrations SET status = 'APROVED' WHERE id = $1`, [a.registrationId]);
    expect(await collectionCensus(amphora({ order_id: null }))).toEqual([expect.objectContaining({ disposition: "skip", reason: expect.stringMatching(/^order-unknown/) })]);
  });

  it("R1-A8: stored Amphora order A, Amphora's read-back names B → order-mismatch, nothing planned; agreeing or unbound → planned with the OBSERVED order", async () => {
    const { registrationId } = await preN1Parcel();
    await q(`UPDATE parcel_registrations SET amphora_order_id = 'SHP STORED-A' WHERE id = $1`, [registrationId]);
    const census = await collectionCensus(amphora({ order_id: "SHP OBSERVED-B" }));
    expect(census).toEqual([
      expect.objectContaining({
        disposition: "skip",
        amphoraOrderId: "SHP OBSERVED-B",
        reason: `order-mismatch: stored Amphora order SHP STORED-A, but Amphora's read-back of RET ${ORDER}1 names SHP OBSERVED-B`,
      }),
    ]);
    // Even handed to apply, a skipped entry plans nothing and contacts no one.
    expect(await apply(census)).toEqual([expect.objectContaining({ outcome: "skipped" })]);
    expect(await requests()).toEqual([]);
    expect(await q(`SELECT amphora_order_id FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ amphora_order_id: "SHP STORED-A" }]);
    // The stored id agrees with the read-back: planned, on that order.
    await q(`UPDATE parcel_registrations SET amphora_order_id = $2 WHERE id = $1`, [registrationId, SHP]);
    expect(await collectionCensus(amphora())).toEqual([expect.objectContaining({ disposition: "plan", amphoraOrderId: SHP })]);
  });

  it("pinned unchanged: CORREOS and SELF parcels are never censused; a received one is not either", async () => {
    await preN1Parcel("CORREOS", "701");
    await preN1Parcel("SELF", "702");
    expect(await collectionCensus(amphora())).toEqual([]);
    const { registrationId } = await preN1Parcel("AMPHORA", "703");
    await q(`UPDATE parcel_registrations SET status = 'RECEIVED' WHERE id = $1`, [registrationId]);
    expect(await collectionCensus(amphora())).toEqual([]);
  });
});

describe("apply the approved census (R2-4, R3-b)", () => {
  it("D5-A: a queued unconfirmed milestone: re-bound to the request (same row), it waits for the confirmation; nothing is sent; the ask is planned as durable work and NOT started", async () => {
    const { registrationId } = await preN1Parcel();
    const queued = await notice(registrationId, "undispatched");
    const census = await collectionCensus(amphora());
    expect(census[0]).toMatchObject({ disposition: "plan", notice: { id: queued, state: "undispatched" }, noticeWarning: null });
    const [out] = await apply(census);
    expect(out).toMatchObject({ outcome: "planned" });
    const [req] = await requests();
    expect(req).toMatchObject({ registration_id: registrationId, owner: "normal", state: "planned" });
    expect(await q(`SELECT amphora_order_id FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([{ amphora_order_id: SHP }]);
    expect(await effectRow(queued)).toEqual({ state: "undispatched", collection_request_id: req.id, collection_confirmation_id: null });
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE registration_id = $1 AND command_key = 'milestone:collection'`, [registrationId])).toEqual([{ n: 1 }]);
    // D5-A: durable, verified by its ids, and nothing dispatched or started (activation runs it).
    expect(started).toEqual([]);
    expect(await verifyCollectionApply([out])).toEqual([
      { registrationId, requestId: req.id, askId: (out as any).askId, noticeId: queued, ok: true, problems: [] },
    ]);
    expect(await effectRow((out as any).askId)).toMatchObject({ state: "undispatched" });
    expect(((await dispatchEffect(mint(ORDER), { effectId: queued, orderId: ORDER })) as any).status).toBe("waiting");
    expect(sent.messages).toEqual([]);
  });

  it("a historical notice: kept and bound; the confirmation records the date and plans (and starts) nothing", async () => {
    const { registrationId } = await preN1Parcel();
    const historical = await notice(registrationId, "historical");
    const [out] = await apply(await collectionCensus(amphora()));
    expect(out).toMatchObject({ outcome: "planned" });
    const requestId = (out as any).requestId;
    await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), dispatched_at = now(), request = '{}'::jsonb, outcome_at = now()
              WHERE collection_request_id = $1 AND kind = 'amphora_pickup'`, [requestId]);
    await q(`UPDATE collection_requests SET state = 'asked', ticket_id = 'order SHP 700 API', asked_at = now() WHERE id = $1`, [requestId]);
    const begun: string[] = [];
    const confirmed = await confirmCollection(
      mint,
      { confirmationId: "eeeeeeee-0000-4000-8000-000000000001", requestId, request: { date: weekdayIn(7), ticketId: "order SHP 700 API", messageStamp: "s1", by: "ops" } },
      {
        readTickets: async () => [{ gap: "order SHP 700 API", entity_id: SHP, scope: "order", is_closed: false, messages: [{ date: "s1", side: "amphora", message: "ok" }] }] as any,
        start: async (_j, id) => void begun.push(id),
      }
    );
    expect(confirmed).toMatchObject({ state: "confirmed" });
    expect(begun).toEqual([]);
    expect(await effectRow(historical)).toMatchObject({ state: "historical", collection_request_id: requestId });
    expect(sent.messages).toEqual([]);
  });

  it("an unknown send: bound and left to resolve-effect; a proven not-sent goes back to undispatched and then waits for the confirmation", async () => {
    const { registrationId } = await preN1Parcel();
    const unknown = await notice(registrationId, "unknown");
    const census = await collectionCensus(amphora());
    expect(census[0].notice).toMatchObject({ state: "unknown" });
    const [out] = await apply(census);
    expect(out).toMatchObject({ outcome: "planned" });
    expect(await effectRow(unknown)).toMatchObject({ state: "unknown", collection_request_id: (out as any).requestId });
    const resolved = await resolveEffect(systemTarget("resolve-effect"), unknown, { verb: "redispatch", by: "ops", evidence: "Postmark has no message for it" }, { write: true });
    expect(resolved).toMatchObject({ ok: true });
    expect((await effectRow(unknown)).state).toBe("undispatched");
    expect(((await dispatchEffect(mint(ORDER), { effectId: unknown, orderId: ORDER })) as any).status).toBe("waiting");
    expect(sent.messages).toEqual([]);
  });

  it("a cancel between census and apply: the claim is past, the target is not current — refused, no request, no ask", async () => {
    const { submissionId } = await preN1Parcel();
    const census = await collectionCensus(amphora());
    expect(census[0].disposition).toBe("plan");
    expect(await claimForCancellation(vsub(ORDER, submissionId))).toBe("claimed");
    expect(await apply(census)).toEqual([{ registrationId: census[0].registrationId, outcome: "refused", reason: "target-not-current" }]);
    expect(await requests()).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_pickup'`)).toEqual([{ n: 0 }]);
    expect(started).toEqual([]);
  });

  it("it moved between census and apply (no longer collectible): refused; nothing planned", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(amphora());
    await q(`UPDATE parcel_registrations SET status = 'TRAVELLING' WHERE id = $1`, [registrationId]);
    expect(await apply(census)).toEqual([{ registrationId, outcome: "refused", reason: "not-collectible" }]);
    expect(await requests()).toEqual([]);
  });

  it("a rerun is idempotent: one request, one ask, one notice; the second apply answers already-requested", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(amphora());
    expect((await apply(census))[0].outcome).toBe("planned");
    expect(await apply(census)).toEqual([{ registrationId, outcome: "already-requested" }]);
    expect(await q(`SELECT count(*)::int AS n FROM collection_requests`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT kind, count(*)::int AS n FROM shipment_effects WHERE registration_id = $1 GROUP BY kind ORDER BY kind`, [registrationId])).toEqual([
      { kind: "amphora_pickup", n: 1 },
      { kind: "notify", n: 1 },
    ]);
    // A new census no longer lists it.
    expect(await collectionCensus(amphora())).toEqual([]);
  });

  it("a skipped entry is never planned, even if handed to apply", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(amphora({ order_id: null }));
    expect(await apply(census)).toEqual([{ registrationId, outcome: "skipped", reason: expect.stringMatching(/^order-unknown/) }]);
    expect(await requests()).toEqual([]);
  });
});

describe("Q4: the census's Amphora read-back is a fact, written through the one registration-fact writer before planning", () => {
  it("Codex's reproduction: stored APROVED, the census read RECEIVED → apply writes RECEIVED (milestone planned by the writer), plans no request, sends no ask", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(amphora({ internal_status: "RECEIVED" }));
    expect(census[0]).toMatchObject({ registrationId, amphoraStatus: "RECEIVED", amphoraOrderId: SHP });
    const out = await apply(census);
    expect(out).toEqual([{ registrationId, outcome: "refused", reason: "not-collectible" }]);
    expect(await q(`SELECT status, amphora_order_id FROM parcel_registrations WHERE id = $1`, [registrationId])).toEqual([
      { status: "RECEIVED", amphora_order_id: SHP },
    ]);
    expect(await requests()).toEqual([]);
    expect(await q(`SELECT count(*)::int AS n FROM shipment_effects WHERE kind = 'amphora_pickup'`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT command_key FROM shipment_effects WHERE registration_id = $1 AND kind = 'notify'`, [registrationId])).toEqual([
      { command_key: "milestone:received" },
    ]);
    expect(started).toEqual([]);
  });

  it("a TRAVELLING read-back plans nothing either", async () => {
    const { registrationId } = await preN1Parcel();
    expect(await apply(await collectionCensus(amphora({ internal_status: "TRAVELLING" })))).toEqual([
      { registrationId, outcome: "refused", reason: "not-collectible" },
    ]);
    expect(await requests()).toEqual([]);
  });

  it("every censused parcel is read back (a recorded order id too), and the entry carries the fact version it was read at", async () => {
    const { registrationId } = await preN1Parcel();
    await q(`UPDATE parcel_registrations SET amphora_order_id = $2 WHERE id = $1`, [registrationId, SHP]);
    const [{ fact_version }] = await q(`SELECT fact_version FROM parcel_registrations WHERE id = $1`, [registrationId]);
    const census = await collectionCensus(amphora());
    expect(reads).toEqual([[`RET ${ORDER}1`]]);
    expect(census[0]).toMatchObject({ amphoraStatus: "APROVED", factVersion: Number(fact_version), disposition: "plan" });
  });

  it("no read-back for a return: skipped (nothing observed, nothing planned)", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(async () => []);
    expect(census).toEqual([expect.objectContaining({ registrationId, disposition: "skip", reason: expect.stringMatching(/^unread/) })]);
    expect(await apply(census)).toEqual([{ registrationId, outcome: "skipped", reason: expect.stringMatching(/^unread/) }]);
  });

  it("a newer refresh between census and apply wins (the writer's CAS): the census's older read is not written; collectible reads the newer facts", async () => {
    const { registrationId } = await preN1Parcel();
    const census = await collectionCensus(amphora({ internal_status: "APROVED" }));
    // amphora-sync refreshed meanwhile and saw it moving.
    await q(`UPDATE parcel_registrations SET status = 'TRAVELLING', fact_version = fact_version + 1, amphora_order_id = $2 WHERE id = $1`, [
      registrationId,
      SHP,
    ]);
    expect(await apply(census)).toEqual([{ registrationId, outcome: "refused", reason: "not-collectible" }]);
    expect((await q(`SELECT status FROM parcel_registrations WHERE id = $1`, [registrationId]))[0].status).toBe("TRAVELLING");
  });
});
