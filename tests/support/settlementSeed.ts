// Seeds an accepted submission, its lines and their productsorder rows into a
// settlement test database, and builds an admission plan for it with uuid op
// ids — the same rows production would hold after S1 confirmation.
import { randomUUID } from "node:crypto";
import { planAdmission, type PlanInput } from "@/lib/settlement/plan";
import type { SubmissionLineRow } from "@/lib/settlement/ledger";
import { line, planInput, submission as submissionFixture } from "./planFixtures";

type Exec = { exec: (sql: string) => Promise<unknown>; query: (sql: string, params?: any[]) => Promise<any> };

export async function seedSubmission(
  pg: Exec,
  opts: {
    orderId?: string;
    lines?: SubmissionLineRow[];
    tender?: "refund" | "credit";
    residualCents?: number;
    /**
     * F4-4a: the parcel the lines travel in (one lifecycle registration, its
     * link and shipment, a parcel line per row with SKU `SKU-<row>`). By
     * default the warehouse counted every unit (`received: "all"`), so the
     * receipt covers admission; `"none"` = not counted yet; a map = the units
     * counted per row's SKU; `parcel: false` = no parcel at all.
     */
    parcel?: false | { received?: "all" | "none" | Record<number, number>; method?: string };
  } = {}
) {
  const orderId = opts.orderId ?? "100";
  const lines = opts.lines ?? [line(1)];
  const id = randomUUID();
  await pg.query(`INSERT INTO orders (id, order_number) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
    orderId,
    `#${orderId}`,
  ]);
  for (const l of lines) {
    await pg.query(
      `INSERT INTO productsorder (id, order_id, line_item, product_id, title, variant_title, variant_id,
         price, quantity, changed, action, confirmed, return_id, return_line_item_id, transaction_id,
         new_variant_id)
       VALUES ($1, $2, 'li-' || $1::int::text, 'p', 't', 'M', 'v', '50.00', $3, false, $4, true, 'gid://shopify/Return/1', $5,
               'gid://shopify/OrderTransaction/7', $6)
       ON CONFLICT (id) DO NOTHING`,
      [l.productsorderId, orderId, l.quantity, l.action, l.returnLineItemId, l.newVariantId]
    );
  }
  const owed = lines.reduce((s, l) => s + l.payCents, 0) + (opts.residualCents ?? 0);
  await pg.query(
    `INSERT INTO return_submissions (email_locale, email_locale_basis, id, order_id, state, tender, return_method, return_leg_cents,
       outbound_leg_cents, charged_fee_cents, returned_value_cents, replacement_value_cents, net_cents,
       stripe_charge_cents, waived_cents, owed_cents, residual_cents, accepted_at, payment_provenance)
     VALUES ('es', 'request', $1, $2, 'accepted', $3, 'CORREOS', 0, 0, 0, $4, 0, $4, 0, 0, $4, $5, now(), 'free')`,
    [id, orderId, opts.tender ?? "refund", owed, opts.residualCents ?? 0]
  );
  for (const l of lines) {
    await pg.query(
      `INSERT INTO submission_lines (submission_id, submission_state, productsorder_id, shopify_line_item_id, quantity,
         action, new_variant_id, returned_cents, replacement_cents, pay_cents, stripe_funded_cents,
         fulfillment_line_item_id, return_line_item_id, carried_cents)
       VALUES ($1, (SELECT state FROM return_submissions WHERE id = $1), $2, $11, $3, $4, $5, $6, 0, $7, $8, $9, $10, $6)`,
      [id, l.productsorderId, l.quantity, l.action, l.newVariantId, l.returnedCents, l.payCents,
       l.stripeFundedCents, l.fulfillmentLineItemId, l.returnLineItemId, l.shopifyLineItemId]
    );
  }
  let registrationId: string | null = null;
  if (opts.parcel !== false) {
    const received = opts.parcel?.received ?? "all";
    const items =
      received === "none"
        ? null
        : Object.fromEntries(
            lines.map((l) => [`SKU-${l.productsorderId}`, received === "all" ? l.quantity : received[l.productsorderId] ?? 0])
          );
    registrationId = randomUUID();
    await pg.query(
      `INSERT INTO parcel_registrations (email_locale, email_locale_basis, id, order_id, origin, amphora_return_id, status, received_items, received_observed_at, count_state)
       VALUES ('es', 'order-record', $1::uuid, $2::text, 'lifecycle', $3::text, $4::text, $5::jsonb, CASE WHEN $5::jsonb IS NULL THEN NULL ELSE now() END,
               CASE WHEN $5::jsonb IS NULL THEN NULL ELSE 'counted' END)`,
      [registrationId, orderId, `RET ${registrationId}`, items ? "RECEIVED" : "PENDING", items ? JSON.stringify(items) : null]
    );
    await pg.query(
      `INSERT INTO registration_links (registration_id, order_id, submission_id, shopify_return_id, decided_by)
       VALUES ($1::uuid, $2::text, $3::uuid, 'gid://shopify/Return/1', 'lifecycle')`,
      [registrationId, orderId, id]
    );
    await pg.query(
      `INSERT INTO return_shipments (submission_id, order_id, method, registration_id) VALUES ($1::uuid, $2::text, $3::text, $4::uuid)`,
      [id, orderId, opts.parcel?.method ?? "CORREOS", registrationId]
    );
    for (const l of lines) {
      await pg.query(
        `INSERT INTO parcel_lines (registration_id, registration_state, order_id, productsorder_id, submission_id,
           shopify_return_line_item_id, sku, quantity, source)
         VALUES ($1::uuid, 'live', $2::text, $3::int, $4::uuid, $5::text, $6::text, $7::int, 'checked_request')`,
        [registrationId, orderId, l.productsorderId, id, l.returnLineItemId, `SKU-${l.productsorderId}`, l.quantity]
      );
    }
  }
  return { id, orderId, lines, registrationId, tender: opts.tender ?? "refund", residualCents: opts.residualCents ?? 0 };
}

/** The plan production would admit for a seeded submission, with uuid op ids. */
export function planFor(
  seeded: {
    id: string;
    orderId: string;
    lines: SubmissionLineRow[];
    tender: "refund" | "credit";
    residualCents: number;
  },
  over: Partial<PlanInput> = {}
) {
  const { submission, ...rest } = over;
  const plan = planAdmission(
    planInput(seeded.lines, {
      submission: submissionFixture({
        id: seeded.id,
        orderId: seeded.orderId,
        tender: seeded.tender,
        residualCents: seeded.residualCents,
        ...(submission ?? {}),
      }),
      order: { ...planInput([]).order, id: seeded.orderId },
      newId: () => randomUUID(),
      ...rest,
    })
  );
  if (!plan.ok) throw new Error(JSON.stringify(plan.refusal));
  return plan;
}

/**
 * A `release_hold` operation as the planner froze it BEFORE FX (FX removed that
 * planner): a literal historical row, for the code paths that still read one
 * (evidence, operator done, the A3 legacy refusal).
 */
export async function insertFrozenReleaseHold(
  pg: Exec,
  input: { submissionId: string; orderId: string; after: string | null; draftOrderId: string; state?: string }
) {
  const id = randomUUID();
  const request = {
    kind: "release_hold",
    variables: { input: { id: input.draftOrderId } },
    check: { draftOrderId: input.draftOrderId, orderId: input.orderId },
  };
  await pg.query(
    `INSERT INTO settlement_operations (id, submission_id, kind, scope_key, members, after, request, state,
       dispatched_at, attempt, owner, lease_until)
     VALUES ($1, $2, 'release_hold', $3, '{}', $4, $5::jsonb, $6,
             CASE WHEN $6 IN ('dispatched', 'unresolved') THEN now() - interval '1 hour' END,
             CASE WHEN $6 = 'pending' THEN 0 ELSE 1 END, NULL, NULL)`,
    [id, input.submissionId, `hold:${input.submissionId}`, input.after, JSON.stringify(request), input.state ?? "pending"]
  );
  return { id, request };
}

/** R3-1: bind `paymentId` to `submissionId` as its original payment, pointer and relation row (a test's shared payment). */
export async function bindSharedPayment(pg: Exec, submissionId: string, paymentId: string, extra = "") {
  await pg.query(
    `WITH sp AS (INSERT INTO submission_payments (submission_id, payment_id, order_id, role)
                 SELECT id, $2, order_id, 'original' FROM return_submissions WHERE id = $1 RETURNING 1)
     UPDATE return_submissions SET replacement_value_cents = returned_value_cents + 500, net_cents = -500,
       stripe_charge_cents = 500, payment_id = $2, payment_provenance = 'paid'${extra} WHERE id = $1`,
    [submissionId, paymentId]
  );
}

/**
 * F4-2 Q1 (drizzle/0020): a charged agreed submission owns its payment. Makes
 * `submissionId` a paid one — the card covered `cents` the garments did not —
 * by inserting the `order_payments` row for `intent` and binding it, as the
 * paid acceptance does in one statement (lib/server/submissionScope.ts).
 */
export async function bindPaidSubmission(
  pg: Exec,
  submissionId: string,
  cents: number,
  intent: string,
  /** How the shortfall arose: by default the replacement outweighs the garments by `cents`. */
  shortfall: string = "replacement_value_cents = returned_value_cents + $2, net_cents = -$2"
) {
  // R3-1: and its `original` row of submission_payments, in the same statement.
  await pg.query(
    `WITH s AS (SELECT order_id FROM return_submissions WHERE id = $1),
          pay AS (INSERT INTO order_payments (order_id, stripe_payment_intent, provenance, evidence)
                  SELECT order_id, $3, 'portal_checkout', '{"source":"test"}'::jsonb FROM s RETURNING id, order_id),
          sp AS (INSERT INTO submission_payments (submission_id, payment_id, order_id, role)
                 SELECT $1, id, order_id, 'original' FROM pay RETURNING 1)
     UPDATE return_submissions
        SET ${shortfall}, stripe_charge_cents = $2,
            stripe_payment_intent = $3, payment_id = (SELECT id FROM pay), payment_provenance = 'paid'
      WHERE id = $1`,
    [submissionId, cents, intent]
  );
}

/** D2-A (drizzle/0031): a fresh admission identity for a direct insertAdmission call. */
export function admissionIdentity(runId: string = randomUUID()) {
  return { admissionId: randomUUID(), runId };
}
