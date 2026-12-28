import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";
import { sys, vid, vsub } from "./support/verified";
import type { RefundDispatch } from "@/lib/server/refundPayment";

// cm-plan Q2 (Codex code review 2, finding 2): reissue vs an open cancellation.
//
// Codex's reproduction: a paid customer cancel was claimed and its sender
// paused after dispatch; reissue succeeded although `holder = cancellation`
// and the command was `dispatched`. Resumed, the cancellation's finish
// followed the shipments' CURRENT registration: the original parcel stayed
// `superseded`, the REPLACEMENT (locator NEW-PARCEL) became `cancelled`, the
// refund was sent.
//
// Q2: (a) reissue refuses through the SAME held predicate as both cancel
// claims (lib/cancellation/held.ts), which names an open cancellation; (b) a
// cancel command acts only on its FROZEN registration and members — finishing
// never follows a shipment to a parcel the command did not claim.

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

const stripe = { sent: [] as string[] };
const send = async (payment: { id: string; paymentIntent: string }, key: string): Promise<RefundDispatch> => {
  stripe.sent.push(`${key}|${payment.paymentIntent}`);
  return { kind: "confirmed", externalId: `re_${stripe.sent.length}`, evidence: { status: "succeeded" } };
};
vi.mock("@/lib/server/refundPayment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/refundPayment")>()),
  sendPaymentRefund: (payment: { id: string; paymentIntent: string }) => send(payment, `payment-refund:${payment.id}`),
}));

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;

beforeAll(() => env.ready);
beforeEach(async () => {
  await env.reset();
  stripe.sent.length = 0;
});

async function paid() {
  const s = await seedSubmission(env.pg, { lines: [line(1)], parcel: { received: "none" } });
  await bindPaidSubmission(env.pg, s.id, 500, "pi_1");
  await q(`UPDATE parcel_registrations SET amphora_return_id = 'RET 9' WHERE id = $1`, [s.registrationId]);
  return s;
}
const reissueInput = (registrationId: string) => ({
  registrationId,
  labelId: null,
  locator: "NEW-PARCEL",
  carrier: "UPS",
  by: "santi",
  evidence: "label lost",
});
const parcels = async () => q(`SELECT id, state FROM parcel_registrations ORDER BY created_at, id`);
const customerDeps = {
  shopifyCancel: async () => ({ ok: true }),
  refundSender: send,
  startNotice: async () => undefined,
};

describe("Q2a: an open cancellation refuses reissue (the shared held predicate)", () => {
  it("Codex's reproduction: reissue while the customer's cancel is dispatched is refused held; the cancel then finishes ITS parcel", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const claimed = await claimForCancellationWithPayments(vsub("100", sub.id));
    expect(claimed.outcome).toBe("claimed");
    const { loadCommand, dispatchCustomerCancel, followUpCustomerCancel } = await import("@/lib/cancellation/customer");
    const command = (await loadCommand(claimed.commandId!))!;
    const ops = await import("@/lib/parcels/ops");

    // The sender is paused after `dispatched` committed: an operator reissues now.
    const during: string[] = [];
    const sent = await dispatchCustomerCancel(vid("100"), command, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 9" }, async () => {
      expect((await q(`SELECT state FROM registration_commands WHERE id = $1`, [command.id]))[0].state).toBe("dispatched");
      during.push(await ops.reissue(sys, reissueInput(sub.registrationId!), { write: false }));
      during.push(await ops.reissue(sys, reissueInput(sub.registrationId!), { write: true }));
      return { kind: "confirmed" };
    });
    expect(sent).toEqual({ kind: "confirmed" });
    expect(during).toEqual([expect.stringMatching(/^refused: held/), expect.stringMatching(/^refused: held/)]);
    expect(during[0]).toContain(command.id);

    await followUpCustomerCancel(vid("100"), command.id, customerDeps);
    // One parcel, the one the command claimed: cancelled. No replacement exists.
    expect(await parcels()).toEqual([{ id: sub.registrationId, state: "cancelled" }]);
    expect(stripe.sent).toHaveLength(1);
  });

  it("the registration cancel's command (dispatched, unknown) refuses reissue the same way", async () => {
    const sub = await paid();
    const ops = await import("@/lib/parcels/ops");
    const providers = {
      amphoraCancel: async () => ({ kind: "unknown", detail: "socket hang up" }) as const,
      shopifyCancel: async () => ({ ok: true }),
      refundSender: send,
      finish: async () => undefined,
    };
    expect(await ops.cancelRegistration(sys, { registrationId: sub.registrationId!, by: "santi" }, providers as any, { write: true })).toMatch(
      /unknown/
    );
    expect(await ops.reissue(sys, reissueInput(sub.registrationId!), { write: true })).toMatch(/^refused: held/);
    expect(await parcels()).toEqual([{ id: sub.registrationId, state: "live" }]);
  });

  it("a settled-by-hand / open settlement hold refuses reissue too (one predicate for every physical writer)", async () => {
    const sub = await paid();
    await q(`INSERT INTO settlement_holds (id, submission_id, cause, detail) VALUES (gen_random_uuid(), $1, 'stock-short', '{}'::jsonb)`, [
      sub.id,
    ]);
    const ops = await import("@/lib/parcels/ops");
    expect(await ops.reissue(sys, reissueInput(sub.registrationId!), { write: true })).toMatch(/^refused: held/);
  });

  it("control: a rejected cancel released its hold — reissue proceeds", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const claimed = await claimForCancellationWithPayments(vsub("100", sub.id));
    const { loadCommand, dispatchCustomerCancel } = await import("@/lib/cancellation/customer");
    const command = (await loadCommand(claimed.commandId!))!;
    await dispatchCustomerCancel(vid("100"), command, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 9" }, async () => ({
      kind: "rejected",
      detail: "HTTP 404",
    }));
    const ops = await import("@/lib/parcels/ops");
    expect(await ops.reissue(sys, reissueInput(sub.registrationId!), { write: true })).toMatch(/^superseded/);
  });
});

describe("Q2b: a cancel command finishes only its FROZEN registration", () => {
  it("a shipment moved off the frozen parcel (any writer): finishing refuses, the other parcel untouched, the command stays confirmed", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments, finishCancellation, submissionOf } = await import("@/lib/server/submissionScope");
    const claimed = await claimForCancellationWithPayments(vsub("100", sub.id));
    const { loadCommand, dispatchCustomerCancel } = await import("@/lib/cancellation/customer");
    const command = (await loadCommand(claimed.commandId!))!;
    await dispatchCustomerCancel(vid("100"), command, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 9" }, async () => ({
      kind: "confirmed",
    }));
    // A writer that bypassed the exclusion: the member's shipment now travels in another parcel.
    const [{ id: other }] = await q(
      `INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, locator, carrier) VALUES ('es', 'order-record', gen_random_uuid(), '100', 'lifecycle', 'NEW-PARCEL', 'UPS') RETURNING id`
    );
    await q(
      `INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
       VALUES ($1::uuid, '100', $2::uuid, 'gid://shopify/Return/1', 'lifecycle')`,
      [other, sub.id]
    );
    await q(`UPDATE return_shipments SET registration_id = $2 WHERE submission_id = $1`, [sub.id, other]);

    const s = (await submissionOf(vid("100"), sub.id))!;
    await expect(finishCancellation(vid("100"), [s], { id: command.id })).rejects.toThrow(/cancel-target-moved/);
    expect((await q(`SELECT state FROM parcel_registrations WHERE id = $1`, [other]))[0].state).toBe("live");
    expect((await q(`SELECT state FROM registration_commands WHERE id = $1`, [command.id]))[0].state).toBe("confirmed");
    expect((await q(`SELECT state FROM return_submissions WHERE id = $1`, [sub.id]))[0].state).toBe("accepted");
  });

  it("control: on its frozen parcel the finish cancels it", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments, finishCancellation, submissionOf } = await import("@/lib/server/submissionScope");
    const claimed = await claimForCancellationWithPayments(vsub("100", sub.id));
    const { loadCommand, dispatchCustomerCancel } = await import("@/lib/cancellation/customer");
    const command = (await loadCommand(claimed.commandId!))!;
    await dispatchCustomerCancel(vid("100"), command, { shopifyReturnId: "gid://shopify/Return/1" }, { returnId: "RET 9" }, async () => ({
      kind: "confirmed",
    }));
    const s = (await submissionOf(vid("100"), sub.id))!;
    await finishCancellation(vid("100"), [s], { id: command.id });
    expect((await parcels())[0]).toMatchObject({ id: sub.registrationId, state: "cancelled" });
  });
  it("the customer's Amphora cancel reads the return of the FROZEN parcel only (storedAmphoraReturns within the command's registration)", async () => {
    const sub = await paid();
    const { claimForCancellationWithPayments } = await import("@/lib/server/submissionScope");
    const claimed = await claimForCancellationWithPayments(vsub("100", sub.id));
    const { loadCommand } = await import("@/lib/cancellation/customer");
    const command = (await loadCommand(claimed.commandId!))!;
    const { storedAmphoraReturns } = await import("@/lib/server/amphoraReturnOf");
    const within = { registrationId: command.registration_id };
    expect((await storedAmphoraReturns(vid("100"), [sub.id], within)).get(sub.id)).toEqual({ kind: "stored", returnId: "RET 9" });

    const [{ id: other }] = await q(
      `INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, amphora_return_id) VALUES ('es', 'order-record', gen_random_uuid(), '100', 'lifecycle', 'RET NEW') RETURNING id`
    );
    await q(
      `INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
       VALUES ($1::uuid, '100', $2::uuid, 'gid://shopify/Return/1', 'lifecycle')`,
      [other, sub.id]
    );
    await q(`UPDATE return_shipments SET registration_id = $2 WHERE submission_id = $1`, [sub.id, other]);
    expect((await storedAmphoraReturns(vid("100"), [sub.id], within)).get(sub.id)).toMatchObject({
      kind: "missing",
      why: expect.stringContaining("no longer travels"),
    });
  });
});
