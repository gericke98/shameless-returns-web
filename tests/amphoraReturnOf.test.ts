import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settlementDatabase } from "./support/settlementDb";
import { vid } from "./support/verified";

// F7 (incident #313313): the Amphora return behind a submission is the id
// Amphora gave us and amphora_create stored, never derived from the order.
// Real 0017 SQL on PGlite; one case per answer the data can give.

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

import {
  registrationOfAmphoraReturn,
  shipmentOfAmphoraReturn,
  soleLiveMemberOfLiveParcel,
  storedAmphoraReturns,
} from "@/lib/server/amphoraReturnOf";
import { claimForCancellation } from "@/lib/server/submissionScope";
import { vsub } from "./support/verified";
import { insertShipment } from "./support/parcelShipment";

const q = async (text: string, params: any[] = []) => (await env.pg.query<any>(text, params)).rows;
const ORDER = "100";
const sub = (n: number) => `11111111-1111-4111-8111-00000000000${n}`;
const ship = (n: number) => `33333333-3333-4333-8333-00000000000${n}`;

async function order(id: string) {
  await q(`INSERT INTO orders (id, order_number, subtotal, email, shipping_name, shipping_address1, shipping_zip,
             shipping_city, shipping_province, shipping_country, shipping_phone, locale)
           VALUES ($1, $2, 0, 'a@example.com', 'Ana Ruiz', 'Calle Mayor 12', '28001', 'Madrid', 'Madrid', 'Spain', '600000000', 'es')`,
    [id, `#${id}`]);
}
async function submission(n: number, orderId = ORDER) {
  await q(`INSERT INTO return_submissions (id, order_id, state, tender, return_method, return_leg_cents,
             outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
             stripe_charge_cents, waived_cents, owed_cents, residual_cents, processing_at, lifecycle_generation)
           VALUES ($1, $2, 'processing', 'credit', 'SELF', 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), 1)`, [sub(n), orderId]);
}
/** A shipment of `method` whose amphora_create is in `state` (or not planned), storing `returnId` (or not). */
async function shipment(n: number, method: string, create: string | null, returnId: string | null = null, resolution: string | null = null) {
  await insertShipment(q, { id: ship(n), submissionId: sub(n), orderId: ORDER, method, amphoraReturnId: returnId });
  if (create === null) return;
  await q(`INSERT INTO shipment_effects (shipment_id, kind, command_key, seq) VALUES ($1, 'amphora_create', '', 2)`, [ship(n)]);
  if (create === "undispatched") return;
  await q(
    `UPDATE shipment_effects SET state = $2, resolution = $3, claim_token = gen_random_uuid(), generation = 1, request = '{}'::jsonb,
       dispatched_at = now(), outcome_at = now(), external_id = $4,
       resolution_id = CASE WHEN $2 = 'resolved' THEN gen_random_uuid() END,
       resolved_by = CASE WHEN $2 = 'resolved' THEN 'santi' END, resolved_at = CASE WHEN $2 = 'resolved' THEN now() END
     WHERE shipment_id = $1`,
    [ship(n), create, resolution, returnId]
  );
}

beforeAll(async () => {
  await env.ready;
});
beforeEach(async () => {
  await env.reset();
  await order(ORDER);
});

describe("storedAmphoraReturns", () => {
  it("answers from the data, one submission at a time", async () => {
    // 1: Amphora issued `RET …` for it; that is what is stored and answered.
    await submission(1);
    await shipment(1, "SELF", "confirmed", "RET 179614317731942304");
    // 2, 3: SELF, the create never happened (still undispatched; refused).
    await submission(2);
    await shipment(2, "SELF", "undispatched");
    await submission(3);
    await shipment(3, "SELF", "refused");
    // 4: SELF, the create's outcome is unknown: it may exist at Amphora.
    await submission(4);
    await shipment(4, "SELF", "unknown");
    // 5: AMPHORA lane whose create never happened: still no id to act on.
    await submission(5);
    await shipment(5, "AMPHORA", "undispatched");
    // 6: no shipment at all (a submission from before the lifecycle).
    await submission(6);
    // 7: another order's submission.
    await order("200");
    await submission(7, "200");

    const found = await storedAmphoraReturns(vid(ORDER), [1, 2, 3, 4, 5, 6, 7].map(sub));
    expect(found.get(sub(1))).toEqual({ kind: "stored", returnId: "RET 179614317731942304" });
    expect(found.get(sub(2))).toMatchObject({ kind: "none" });
    expect(found.get(sub(3))).toMatchObject({ kind: "none" });
    expect(found.get(sub(4))).toMatchObject({ kind: "missing", why: expect.stringMatching(/amphora_create is unknown/) });
    expect(found.get(sub(5))).toMatchObject({ kind: "missing", why: expect.stringMatching(/\(AMPHORA\) stores no Amphora return id/) });
    expect(found.get(sub(6))).toMatchObject({ kind: "missing", why: expect.stringMatching(/no shipment recorded/) });
    expect(found.get(sub(7))).toMatchObject({ kind: "missing", why: expect.stringMatching(/not order 100's/) });
  });

  it("an operator's rejection of the create is 'none' for SELF; their confirmation stores the id", async () => {
    await submission(1);
    await shipment(1, "SELF", "resolved", null, "rejected");
    await submission(2);
    await shipment(2, "SELF", "resolved", "RET 5", "confirmed");
    const found = await storedAmphoraReturns(vid(ORDER), [sub(1), sub(2)]);
    expect(found.get(sub(1))).toMatchObject({ kind: "none" });
    expect(found.get(sub(2))).toEqual({ kind: "stored", returnId: "RET 5" });
  });
});

describe("shipmentOfAmphoraReturn (gap b: the webhook's only way in)", () => {
  it("finds the shipment by the exact stored id — RET and SHP alike — and nothing else", async () => {
    await submission(1);
    await shipment(1, "AMPHORA", "confirmed", "RET 179614317731942304");
    await submission(2);
    await shipment(2, "AMPHORA", "confirmed", `SHP ${ORDER}`);
    expect(await shipmentOfAmphoraReturn("RET 179614317731942304")).toEqual({ submissionId: sub(1), orderId: ORDER });
    expect(await shipmentOfAmphoraReturn(`SHP ${ORDER}`)).toEqual({ submissionId: sub(2), orderId: ORDER });
    expect(await shipmentOfAmphoraReturn("RET 1")).toBeNull();
    expect(await shipmentOfAmphoraReturn("")).toBeNull();
  });
});

// F4-4a: the Amphora record is the PARCEL's. A parcel shared by two
// submissions (a legacy decision) names no single submission, is never
// approved from outside the lifecycle, and is never part-cancelled.
describe("a shared parcel (F4-4a K6/S3)", () => {
  async function shared() {
    await submission(1);
    await shipment(1, "AMPHORA", "confirmed", "RET 77");
    await submission(2);
    const [{ registration_id }] = await q(`SELECT registration_id FROM return_shipments WHERE id = $1`, [ship(1)]);
    await q(`INSERT INTO registration_links (registration_id, order_id, submission_id, decided_by) VALUES ($1, $2, $3, 'lifecycle')`,
      [registration_id, ORDER, sub(2)]);
    await q(`INSERT INTO return_shipments (id, submission_id, order_id, method, registration_id) VALUES ($1, $2, $3, 'AMPHORA', $4)`,
      [ship(2), sub(2), ORDER, registration_id]);
    return String(registration_id);
  }

  it("the webhook's lookup names the parcel and both members, and no single submission", async () => {
    const reg = await shared();
    expect(await registrationOfAmphoraReturn("RET 77")).toEqual({ registrationId: reg, orderId: ORDER, submissionIds: [sub(1), sub(2)] });
    expect(await shipmentOfAmphoraReturn("RET 77")).toBeNull();
  });

  it("soleLiveMemberOfLiveParcel: true for a parcel of one, false when shared or cancelled", async () => {
    await submission(3);
    await shipment(3, "SELF", null, "RET 3");
    expect(await soleLiveMemberOfLiveParcel(vid(ORDER), sub(3))).toBe(true);
    await q(`UPDATE parcel_registrations SET state = 'cancelled', cancelled_at = now()
              WHERE id = (SELECT registration_id FROM return_shipments WHERE id = $1)`, [ship(3)]);
    expect(await soleLiveMemberOfLiveParcel(vid(ORDER), sub(3))).toBe(false);
    await shared();
    expect(await soleLiveMemberOfLiveParcel(vid(ORDER), sub(1))).toBe(false);
  });

  it("a customer cannot cancel part of a shared parcel: shared-parcel, nothing held", async () => {
    await shared();
    await q(`UPDATE return_submissions SET state = 'accepted', accepted_at = now() WHERE id IN ($1, $2)`, [sub(1), sub(2)]);
    expect(await claimForCancellation(vsub(ORDER, sub(1)))).toBe("shared-parcel");
    expect(await q(`SELECT holder FROM return_submissions WHERE id = $1`, [sub(1)])).toEqual([{ holder: null }]);
    // Once the other member's shipment is cancelled, the parcel is this submission's alone.
    await q(`UPDATE return_shipments SET cancelled_at = now() WHERE id = $1`, [ship(2)]);
    expect(await claimForCancellation(vsub(ORDER, sub(1)))).toBe("claimed");
  });
});
