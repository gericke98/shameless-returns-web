import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { vid, vsub } from "./support/verified";
import { heldByConfirmedCancel } from "./support/cancelCommand";

// Codex whole-branch review (35f2719) finding 7 / fix F7: the customer's
// cancellation email was a direct Postmark send AFTER the cancellation
// committed — a crash in between, or a failed send, lost it (no intent
// persisted). Now: `finishCancellation` inserts the notice as an effect
// (`notify`, `cancelled:<submission id>`) in the transaction that cancels
// the submission; the effect engine dispatches it (an explicit allow-list
// entry for a cancelled submission), and recovery's unplanned phase owns it
// after a crash. Real SQL (PGlite): finishCancellation, the engine's claim,
// recovery's selection. Mocked: Postmark (the transport) and the order read.

process.env.POSTMARK_SERVER_TOKEN = "pm-token";
process.env.NEXT_PUBLIC_APP_URL = "https://returns.example";
vi.mock("server-only", () => ({}));
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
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
const postmark = vi.hoisted(() => ({ sent: [] as any[], answer: { kind: "accepted", messageId: "pm-1" } as any }));
vi.mock("@/lib/server/postmark", () => ({
  sendPostmark: async (message: any) => {
    postmark.sent.push(message);
    return postmark.answer;
  },
}));
vi.mock("@/db/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/queries")>()),
  getOrderByIdFresh: async (id: string) => ({ id, orderNumber: `#${id}`, email: "c@example.com", locale: "es", shippingName: "Ana" }),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

/** An accepted CORREOS submission (with its shipment), held by its customer's cancellation. */
async function heldForCancellation() {
  const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
  await heldByConfirmedCancel(env.pg, s.id);
  return s;
}
const finish = async (orderId: string, id: string) =>
  (await import("@/lib/server/submissionScope")).finishCancellation(vid(orderId), [vsub(orderId, id)], await commandOf(id));
/** The cancel command holding `submissionId` (K1: finishCancellation finishes it). */
const commandOf = async (submissionId: string) => {
  const [row] = await q(`SELECT holder_command AS id FROM return_submissions WHERE id = $1`, [submissionId]);
  return { id: String(row?.id) };
};
const noticesOf = (submissionId: string) =>
  q(`SELECT e.id, e.kind, e.command_key, e.state FROM shipment_effects e JOIN return_shipments sh ON sh.id = e.shipment_id
      WHERE sh.submission_id = $1 AND e.seq IS NULL ORDER BY e.created_at`, [submissionId]);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  postmark.sent.length = 0;
  postmark.answer = { kind: "accepted", messageId: "pm-1" };
});

describe("F7 — the cancellation notice is durable with the cancellation", () => {
  it("Codex repro, the commit: cancelled AND one undispatched notice keyed by the submission, in one transaction; nothing sent yet", async () => {
    const s = await heldForCancellation();
    const ids = await finish("100", s.id);
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [s.id]))[0].state).toBe("cancelled");
    expect(await noticesOf(s.id)).toEqual([{ id: ids[0], kind: "notify", command_key: `cancelled:${s.id}`, state: "undispatched" }]);
    expect(ids).toHaveLength(1);
    expect(postmark.sent).toEqual([]); // a crash here loses nothing: the intent is a row
  });

  it("the engine sends it once — the old words, the order number, no logo — and records it confirmed", async () => {
    const s = await heldForCancellation();
    const [effectId] = await finish("100", s.id);
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    expect(await dispatchEffect(vid("100"), { effectId, orderId: "100" })).toMatchObject({ status: "confirmed" });
    expect(postmark.sent).toHaveLength(1);
    expect(postmark.sent[0]).toMatchObject({
      to: "c@example.com",
      subject: "Hemos cancelado la devolución de tu pedido #100",
      attachments: [],
      metadata: { submission_id: s.id, effect_id: effectId },
    });
    expect((await noticesOf(s.id))[0].state).toBe("confirmed");
    // Again: an existing outcome is answered, never re-sent.
    await dispatchEffect(vid("100"), { effectId, orderId: "100" });
    expect(postmark.sent).toHaveLength(1);
  });

  it("Codex repro, the send fails: the notice is not lost — its outcome is recorded on the effect", async () => {
    const s = await heldForCancellation();
    const [effectId] = await finish("100", s.id);
    postmark.answer = { kind: "ambiguous", reason: "Postmark 503" };
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    await dispatchEffect(vid("100"), { effectId, orderId: "100" });
    const [notice] = await noticesOf(s.id);
    expect(notice.state).not.toBe("confirmed");
    expect(["unknown", "dispatched", "undispatched"]).toContain(notice.state);
  });

  it("a crash after the commit: recovery's unplanned phase picks the notice up", async () => {
    const s = await heldForCancellation();
    const [effectId] = await finish("100", s.id);
    await q(`UPDATE shipment_effects SET created_at = now() - interval '1 hour' WHERE id = $1`, [effectId]);
    const { unplannedEffectsToRecover } = await import("@/lib/lifecycle/recovery");
    expect((await unplannedEffectsToRecover(10)).map((e) => e.effectId)).toEqual([effectId]);
  });

  it("the allow-list is exactly that notice: another email of a cancelled submission is neither recovered nor claimable", async () => {
    const s = await heldForCancellation();
    await finish("100", s.id);
    const [sh] = await q(`SELECT id FROM return_shipments WHERE submission_id = $1`, [s.id]);
    const [other] = await q(
      `INSERT INTO shipment_effects (shipment_id, kind, command_key, created_at) VALUES ($1, 'notify', 'reminder', now() - interval '1 hour') RETURNING id`,
      [sh.id]
    );
    // Another submission's id in the key is not this submission's notice either.
    const [foreign] = await q(
      `INSERT INTO shipment_effects (shipment_id, kind, command_key, created_at)
       VALUES ($1, 'notify', 'cancelled:' || gen_random_uuid()::text, now() - interval '1 hour') RETURNING id`,
      [sh.id]
    );
    await q(`UPDATE shipment_effects SET created_at = now() - interval '1 hour' WHERE command_key = $1`, [`cancelled:${s.id}`]);
    const { unplannedEffectsToRecover } = await import("@/lib/lifecycle/recovery");
    const listed = (await unplannedEffectsToRecover(10)).map((e) => e.effectId);
    expect(listed).not.toContain(other.id);
    expect(listed).not.toContain(foreign.id);
    const { dispatchEffect } = await import("@/lib/lifecycle/dispatch");
    // The claim's ownership refuses it (the engine's lost-claim exit).
    await expect(dispatchEffect(vid("100"), { effectId: String(other.id), orderId: "100" })).rejects.toThrow(/may no longer dispatch/);
    expect(postmark.sent).toEqual([]);
    expect((await q(`SELECT state FROM shipment_effects WHERE id = $1`, [other.id]))[0].state).toBe("undispatched");
  });

  it("finishing again (a rerun) queues no second notice", async () => {
    const s = await heldForCancellation();
    await finish("100", s.id);
    // K1: the command is finished with the first write; a rerun is refused whole.
    await expect(finish("100", s.id)).rejects.toThrow(/cancel-command-not-confirmed/);
    expect(await noticesOf(s.id)).toHaveLength(1);
  });
});
