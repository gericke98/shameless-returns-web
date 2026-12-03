import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { vsub } from "./support/verified";
import { settlementDatabase } from "./support/settlementDb";
import { bindPaidSubmission, seedSubmission } from "./support/settlementSeed";
import { line } from "./support/planFixtures";

// F4-2 R3/R4/R6: the customer cancels ONE submission. The claim names its own
// Shopify return and the payment it owns (`order_payments`, never the order
// row), and refuses — claiming nothing — what a human must decide: a payment
// shared with another live submission, a submission with no payment binding,
// a parcel already dispatched. Real SQL in PGlite.

vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: (fn: unknown) => fn }));
const env = settlementDatabase();
vi.mock("@/db/drizzle", async () =>
  (await import("./support/drizzleMock")).drizzleModule(
    await (() => ({ default: env.db, transact: (s: any) => env.transact(s), readQuery: (s: any) => env.readQuery(s) }))()
  )
);

const q = async (sql: string, params: any[] = []) => (await env.pg.query<any>(sql, params)).rows;
const claim = async (id: string) => (await import("@/lib/submissionCancellation")).claimSubmissionForCancellation(vsub("100", id));
const holders = async () => (await q("SELECT holder FROM return_submissions ORDER BY created_at, id")).map((r) => r.holder);
/** Not yet collected: the parcel's registration has seen nothing move. */
const seed = (lines = [line(1)]) => seedSubmission(env.pg, { lines, parcel: { received: "none" } });
const paymentOf = async (id: string) => (await q("SELECT payment_id FROM return_submissions WHERE id = $1", [id]))[0].payment_id;

beforeAll(() => env.ready);
beforeEach(() => env.reset());

describe("claimSubmissionForCancellation", () => {
  it("names its own Shopify return and the payment it owns", async () => {
    const a = await seed();
    await bindPaidSubmission(env.pg, a.id, 500, "pi_a");
    expect(await claim(a.id)).toEqual({
      ok: true,
      member: {
        submission: vsub("100", a.id),
        returnId: "gid://shopify/Return/1",
        payment: { kind: "payment", payment: { id: await paymentOf(a.id), paymentIntent: "pi_a" } },
      },
    });
    expect(await holders()).toEqual(["cancellation"]);
  });

  it("a free submission has no payment to reverse", async () => {
    const a = await seed();
    expect(await claim(a.id)).toMatchObject({ ok: true, member: { payment: { kind: "none" } } });
  });

  it("only the named submission is taken; another live submission of the order is untouched", async () => {
    const a = await seed([line(1)]);
    const b = await seed([line(2)]);
    expect(await claim(b.id)).toMatchObject({ ok: true, member: { submission: vsub("100", b.id) } });
    expect(await q("SELECT id, holder FROM return_submissions WHERE holder IS NOT NULL")).toEqual([{ id: b.id, holder: "cancellation" }]);
    expect(a.id).not.toBe(b.id);
  });

  it("Q1: a payment that also paid for another live submission → needs-support, nothing taken", async () => {
    const a = await seed([line(1)]);
    const b = await seed([line(2)]);
    await bindPaidSubmission(env.pg, a.id, 500, "pi_shared");
    await q(
      `UPDATE return_submissions SET replacement_value_cents = returned_value_cents + 500, net_cents = -500,
         stripe_charge_cents = 500, payment_id = $2, payment_provenance = 'paid' WHERE id = $1`,
      [b.id, await paymentOf(a.id)]
    );
    expect(await claim(a.id)).toMatchObject({ ok: false, reason: "needs-support", detail: expect.stringMatching(/shares its payment/) });
    expect(await holders()).toEqual([null, null]);
  });

  it("…but once the other one is cancelled, the payment is this one's alone", async () => {
    const a = await seed([line(1)]);
    const b = await seed([line(2)]);
    await bindPaidSubmission(env.pg, a.id, 500, "pi_shared");
    await q(
      `UPDATE return_submissions SET replacement_value_cents = returned_value_cents + 500, net_cents = -500,
         stripe_charge_cents = 500, payment_id = $2, payment_provenance = 'paid', state = 'cancelled' WHERE id = $1`,
      [b.id, await paymentOf(a.id)]
    );
    expect(await claim(a.id)).toMatchObject({ ok: true, member: { payment: { kind: "payment" } } });
  });

  it("a legacy submission nobody bound to a payment (paid or free not on record) → needs-support, never the order's payment", async () => {
    const a = await seed();
    await q("UPDATE return_submissions SET provenance = 'legacy', payment_provenance = NULL WHERE id = $1", [a.id]);
    await q("UPDATE orders SET stripe_payment_intent = 'pi_order' WHERE id = '100'");
    expect(await claim(a.id)).toMatchObject({ ok: false, reason: "needs-support", detail: expect.stringMatching(/no payment binding/) });
    expect(await holders()).toEqual([null]);
  });

  it("R4: an attempt submitted or verified → in-transit, nothing taken (the order row is not read)", async () => {
    for (const state of ["submitted", "verified"]) {
      await env.reset();
      const a = await seed();
      const [sh] = await q("SELECT id FROM return_shipments WHERE submission_id = $1", [a.id]);
      await q(
        `INSERT INTO tracking_attempts (shipment_id, locator, carrier, carrier_url, state, decided_by, decided_at)
         VALUES ($1, 'RR123456785ES', 'CORREOS', 'https://c', $2, CASE WHEN $2 = 'submitted' THEN NULL ELSE 'ops' END,
                 CASE WHEN $2 = 'submitted' THEN NULL ELSE now() END)`,
        [sh.id, state]
      );
      expect(await claim(a.id)).toEqual({ ok: false, reason: "in-transit" });
      expect(await holders()).toEqual([null]);
    }
  });

  it("R4: the registration reports the parcel moved → in-transit", async () => {
    const a = await seedSubmission(env.pg, { lines: [line(1)] }); // received: the registration says RECEIVED
    expect(await claim(a.id)).toEqual({ ok: false, reason: "in-transit" });
    expect(await holders()).toEqual([null]);
  });
});
