import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { processingSubmission, seedOrder, propose } from "./support/lifecycleFixture";

// F4-2 §3 on the REAL migrations (PGlite): the SELF tracking writers
// (lib/selfTracking.ts), the number claim (Q6), and the "tracking confirmed"
// email the approval's confirmation inserts (A2), through the real executor.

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
const amphora = vi.hoisted(() => ({ approve: vi.fn(), byIds: vi.fn() }));
vi.mock("@/lib/server/amphora", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/amphora")>()),
  approveAmphoraReturn: amphora.approve,
  getAmphoraReturnsByIds: amphora.byIds,
}));
const started = vi.hoisted(() => ({ effects: [] as string[] }));
vi.mock("@/lib/lifecycle/run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lifecycle/run")>()),
  startEffectDispatch: async (_job: unknown, effectId: string) => {
    started.effects.push(effectId);
    return { runId: `run-${effectId}` };
  },
}));

import {
  confirmTrackingAttempt,
  rejectTrackingAttempt,
  releaseTrackingNumber,
  selfTrackingStates,
  selfTrackingToConfirm,
  submitTrackingAttempt,
  type SubmitAttempt,
} from "@/lib/selfTracking";
import { dispatchEffect } from "@/lib/lifecycle/dispatch";
import { buildSelfTrackingConfirmedEmail } from "@/lib/emails";
import { systemTarget } from "@/lib/server/identity";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const job = (order: string) => systemTarget(order, "test");
const attempt = (over: Partial<SubmitAttempt> = {}): SubmitAttempt => ({
  carrier: "NACEX",
  number: "7280/13972666", // the locator (17track R4-9): NACEX's own form, what the handler hands the writer
  carrierUrl: "https://nacex/7280",
  carrierOption: "NACEX",
  autoCheck: false,
  verifiedBy: "carrier:nacex",
  why: null,
  orderNumber: "#1",
  email: "c@example.com",
  dashboardLink: "https://dash",
  ...over,
});
const alerts = () => q(`SELECT dedupe_key FROM ops_alerts ORDER BY dedupe_key`).then((r) => r.map((a) => a.dedupe_key));
const effectsOf = (shipmentId: string) =>
  q(`SELECT kind, command_key, state, seq FROM shipment_effects WHERE shipment_id = $1 AND seq IS NULL ORDER BY created_at, id`, [shipmentId]);

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  await q(`DELETE FROM ops_alerts`);
  started.effects.length = 0;
  amphora.approve.mockReset();
  amphora.byIds.mockReset();
});

describe("the customer's submit", () => {
  it("verified by the carrier: the attempt is verified and its approval effect keyed by the attempt id, in one commit", async () => {
    const { sub, shipmentId } = await processingSubmission(q, "800", "SELF");
    const out = await submitTrackingAttempt(sub, attempt());
    expect(out).toMatchObject({ kind: "verified" });
    const [row] = await q(`SELECT state, decided_by, locator, number_key, source FROM tracking_attempts WHERE shipment_id = $1`, [shipmentId]);
    // R4-9: stored with NACEX's slash; claims under the separator-less key.
    expect(row).toEqual({ state: "verified", decided_by: "carrier:nacex", locator: "7280/13972666", number_key: "728013972666", source: "portal" });
    expect(await effectsOf(shipmentId)).toEqual([
      { kind: "amphora_approve", command_key: (out as any).attemptId, state: "undispatched", seq: null },
    ]);
    expect(await alerts()).toEqual([]);
  });

  it("unverified: submitted, no approval, and ops' to-confirm alert in the same commit", async () => {
    const { sub, shipmentId } = await processingSubmission(q, "800", "SELF");
    const out = await submitTrackingAttempt(sub, attempt({ verifiedBy: null, why: "NACEX did not answer our check" }));
    expect(out).toMatchObject({ kind: "submitted" });
    expect(await effectsOf(shipmentId)).toEqual([]);
    expect(await alerts()).toEqual([`self-tracking-to-confirm:${(out as any).attemptId}`]);
    expect(await selfTrackingStates("800")).toEqual([{ submissionId: sub.id, state: "pending" }]);
    expect((await selfTrackingToConfirm()).map((r) => r.attemptId)).toEqual([(out as any).attemptId]);
  });

  it("a second submit while one is open is already-submitted; a non-SELF or cancelled submission has none to take", async () => {
    const { sub } = await processingSubmission(q, "800", "SELF");
    await submitTrackingAttempt(sub, attempt({ verifiedBy: null }));
    expect(await submitTrackingAttempt(sub, attempt())).toEqual({ kind: "refused", reason: "already-submitted" });

    const other = await processingSubmission(q, "801", "AMPHORA");
    expect(await submitTrackingAttempt(other.sub, attempt())).toEqual({ kind: "refused", reason: "no-active-self-return" });

    const held = await processingSubmission(q, "802", "SELF");
    await q(`UPDATE return_submissions SET holder = 'cancellation' WHERE id = $1`, [held.sub.id]);
    expect(await submitTrackingAttempt(held.sub, attempt())).toEqual({ kind: "refused", reason: "no-active-self-return" });
  });

  it("Q6: a number another return holds — even superseded — is never verified again; release frees it", async () => {
    const a = await processingSubmission(q, "800", "SELF");
    const first = (await submitTrackingAttempt(a.sub, attempt({ number: "NX9A" }))) as any;
    // Amphora's override superseded it (T8 writes this; the claim survives it).
    const [ovr] = await q(
      `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, source, state, decided_by, decided_at)
       VALUES ($1, 'OVR1', 'NACEX', 'u', 'amphora_override', 'rejected', 'amphora', now()) RETURNING id`,
      [a.shipmentId]
    );
    await q(`UPDATE tracking_attempts SET state = 'superseded', superseded_by = $2, superseded_at = now() WHERE id = $1`, [first.attemptId, ovr.id]);
    await q(`UPDATE tracking_attempts SET state = 'verified' WHERE id = $1`, [ovr.id]);

    const c = await processingSubmission(q, "801", "SELF");
    expect(await submitTrackingAttempt(c.sub, attempt({ number: "NX9A" }))).toEqual({ kind: "refused", reason: "tracking-in-use" });
    const [kept] = await q(`SELECT state FROM tracking_attempts WHERE shipment_id = $1`, [c.shipmentId]);
    expect(kept).toEqual({ state: "submitted" });
    expect((await alerts()).filter((k) => k.startsWith("tracking-in-use:"))).toHaveLength(1);
    // ops cannot confirm it either while the number is held
    const [open] = await q(`SELECT id FROM tracking_attempts WHERE shipment_id = $1`, [c.shipmentId]);
    expect(await confirmTrackingAttempt(job("801"), open.id, "santi")).toEqual({ kind: "refused", reason: "tracking-in-use" });
    // audited release, then it can be confirmed
    expect(await releaseTrackingNumber(job("800"), first.attemptId, "santi", "customer reused the box")).toBe(true);
    expect(await confirmTrackingAttempt(job("801"), open.id, "santi")).toMatchObject({ kind: "confirmed" });
  });
});

describe("ops' decision, by attempt id", () => {
  it("confirm: submitted → verified with the approval; a second confirm, or one from another order, is not-pending", async () => {
    const { sub, shipmentId } = await processingSubmission(q, "800", "SELF");
    const { attemptId } = (await submitTrackingAttempt(sub, attempt({ verifiedBy: null }))) as any;
    expect(await confirmTrackingAttempt(job("999"), attemptId, "santi")).toEqual({ kind: "refused", reason: "not-pending" });
    expect(await confirmTrackingAttempt(job("800"), attemptId, "santi")).toMatchObject({ kind: "confirmed", submissionId: sub.id });
    expect(await confirmTrackingAttempt(job("800"), attemptId, "santi")).toEqual({ kind: "refused", reason: "not-pending" });
    expect(await rejectTrackingAttempt(job("800"), attemptId, "santi")).toEqual({ kind: "refused", reason: "not-pending" });
    const [row] = await q(`SELECT state, decided_by FROM tracking_attempts WHERE id = $1`, [attemptId]);
    expect(row).toEqual({ state: "verified", decided_by: "santi" });
    expect((await effectsOf(shipmentId)).map((e) => e.kind)).toEqual(["amphora_approve"]);
  });

  it("reject: submitted → rejected with the durable email effect; the customer may then submit again", async () => {
    const { sub, shipmentId } = await processingSubmission(q, "800", "SELF");
    const { attemptId } = (await submitTrackingAttempt(sub, attempt({ verifiedBy: null }))) as any;
    expect(await rejectTrackingAttempt(job("800"), attemptId, "santi")).toMatchObject({ kind: "rejected" });
    expect(await effectsOf(shipmentId)).toEqual([
      { kind: "notify", command_key: `tracking-rejected:${attemptId}`, state: "undispatched", seq: null },
    ]);
    expect(await selfTrackingStates("800")).toEqual([{ submissionId: sub.id, state: "awaiting" }]);
    expect(await submitTrackingAttempt(sub, attempt())).toMatchObject({ kind: "verified" });
  });
});

describe("A2: the approval's confirmation inserts the customer's 'tracking confirmed' email, once per attempt", () => {
  it("the executor confirms the approval, then starts the email", async () => {
    await seedOrder(q, "800");
    const proposal = await propose("800", "SELF");
    const { acceptFreeSubmission } = await import("@/lib/server/submissionScope");
    await acceptFreeSubmission(proposal);
    const [sh] = await q(`SELECT id, registration_id FROM return_shipments WHERE submission_id = $1`, [proposal.id]);
    await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 5' WHERE id = $1`, [sh.registration_id]);
    await q(`UPDATE shipment_effects SET state = 'confirmed', claim_token = gen_random_uuid(), generation = 0, request = '{}'::jsonb,
               dispatched_at = now(), outcome_at = now() WHERE shipment_id = $1 AND kind = 'amphora_create'`, [sh.id]);
    const out = (await submitTrackingAttempt(proposal, attempt())) as any;
    amphora.approve.mockResolvedValue({ id: "RET 5", internal_status: "APPROVED", carrier_number: "7280/13972666" });

    expect(await dispatchEffect(job("800"), { effectId: out.approveEffectId, orderId: "800" })).toMatchObject({ status: "confirmed" });
    // R4-9: Amphora pins (write-once) NACEX's own form, slash included.
    expect(amphora.approve.mock.calls.map((c: any[]) => c[1]?.carrier_number)).toEqual(["7280/13972666"]);
    const [email] = await q(`SELECT id, state FROM shipment_effects WHERE shipment_id = $1 AND kind = 'notify' AND command_key = $2`, [
      sh.id,
      `tracking-confirmed:${out.attemptId}`,
    ]);
    expect(email.state).toBe("undispatched");
    expect(started.effects).toEqual([String(email.id)]);
  });

  it("the email escapes what the customer typed", () => {
    const es = buildSelfTrackingConfirmedEmail("Ana", "es", "<b>X</b>", "NACEX");
    expect(es.Subject).toBe("Hemos confirmado el seguimiento de tu devolución");
    expect(es.HtmlBody).toContain("&#60;b&#62;X&#60;/b&#62; (NACEX)");
    expect(es.HtmlBody).not.toContain("<b>X</b>");
    const en = buildSelfTrackingConfirmedEmail("Ana", "en", "NX1", "NACEX");
    expect(en.TextBody).toBe(
      "We've confirmed your tracking number NX1 (NACEX). There's nothing else you need to do: we'll email you when your parcel reaches our warehouse and your return is processed."
    );
  });
});
