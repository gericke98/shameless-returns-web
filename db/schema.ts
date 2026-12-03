import { relations, sql } from "drizzle-orm";
import {
  integer,
  text,
  pgTable,
  serial,
  smallint,
  boolean,
  timestamp,
  index,
  primaryKey,
  uuid,
  jsonb,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// Creo una tabla que contenga las orders que han sido editadas
export const orders = pgTable("orders", {
  id: text("id").primaryKey(),
  orderNumber: text("order_number").notNull(),
  subtotal: integer("subtotal").notNull(),
  email: text("email").notNull(),
  shippingName: text("shipping_name").notNull(),
  shippingAddress1: text("shipping_address1").notNull(),
  shippingAddress2: text("shipping_address2"),
  shippingZip: text("shipping_zip").notNull(),
  shippingCity: text("shipping_city").notNull(),
  shippingProvince: text("shipping_province").notNull(),
  shippingCountry: text("shipping_country").notNull(),
  shippingPhone: text("shipping_phone").notNull(),
  // Where the REPLACEMENT goes, when that is not where the parcel came from.
  //
  // All seven are null for almost every order and null is the whole feature:
  // it means "deliver to the collection address above", so every row that
  // predates this reads and prices exactly as it did before. They are never
  // backfilled.
  //
  // These do NOT affect the return leg. The parcel is still collected from
  // shipping_*, which still picks the carrier lane and the customs
  // declaration; only the outbound leg and the exchange order's destination
  // read these.
  deliveryName: text("delivery_name"),
  deliveryAddress1: text("delivery_address1"),
  deliveryAddress2: text("delivery_address2"),
  deliveryZip: text("delivery_zip"),
  deliveryCity: text("delivery_city"),
  deliveryProvince: text("delivery_province"),
  // A display NAME or an ISO-2 code, same as shipping_country — normalizeCountry
  // resolves either.
  deliveryCountry: text("delivery_country"),
  // Tracking number (Correos CodEnvio for ES, or Amphora carrier_number for intl).
  locator: text("locator"),
  // Set for international (Amphora) returns: the carrier code + customer tracking URL.
  carrier: text("carrier"),
  carrierUrl: text("carrier_url"),
  // Latest Amphora lifecycle status seen for this return (PENDING / APROVED —
  // one P, that is the wire spelling / TRAVELLING / PROCESSING_WAREHOUSE /
  // RECEIVED / FINISHED / EXCEPTION ...). Written only by the Amphora status
  // webhook. Null means no webhook has been seen for this order yet.
  returnStatus: text("return_status"),
  /** The tracking notification we have already sent for this parcel:
   *  "accepted" | "in_transit" | "received" | "problem". Null means we have
   *  told the customer nothing yet. */
  lastTrackingKey: text("last_tracking_key"),
  /** WHICH parcel `lastTrackingKey` refers to. A re-registration produces a new
   *  Correos code whose journey legitimately starts over — without this, the
   *  new parcel's "accepted" notice would be suppressed because the old one had
   *  already passed that milestone. */
  lastTrackingLocator: text("last_tracking_locator"),
  // HISTORICAL (FX): the stock-hold draft order placed before FX for this
  // order's exchange. Nothing sets it any more; scripts/release-hold-drafts.ts
  // releases each pointed draft and clears the pointer, and drizzle/0015 then
  // pins it NULL (CHECK orders_no_exchange_reservation). Kept as the
  // migration's input and its history (hold_draft_releases).
  exchangeReservationId: text("exchange_reservation_id"),
  // Language the customer chose in the portal; drives the transactional email.
  locale: text("locale"),
  // The PaymentIntent behind the customer's portal charge, so a cancellation
  // can refund it without a human searching Stripe. Written by the Stripe
  // webhook. Null for free returns, and for anything booked before 2026-08-12
  // — those are recovered by listing sessions for the customer's email.
  stripePaymentIntent: text("stripe_payment_intent"),
  // Set when this order is one of OUR replacement orders (tags `Change` +
  // `Order #NNN`): the id of the order it replaced. Such an order carries only
  // a €0.01 placeholder payment and list prices, so anything that values or
  // refunds its lines must go back through this link. See
  // lib/replacementOrigin.ts.
  exchangeOf: text("exchange_of"),
  // Which lane shipped this return: 'CORREOS' | 'AMPHORA' | 'SELF'. Null on
  // rows created before self-booking existed, which are inferred by country
  // exactly as they were.
  returnMethod: text("return_method"),
  // When the return was confirmed. `orders` has no other timestamp column, so
  // without this there is nothing to measure the abandonment window against.
  returnSubmittedAt: timestamp("return_submitted_at", { withTimezone: true }),
  // Null while a SELF return is still waiting for the customer's tracking.
  trackingSubmittedAt: timestamp("tracking_submitted_at", { withTimezone: true }),
  // Self-booked tracking reaches Amphora (write-once) only once verified: by
  // the carrier at submit, or by an admin in the dashboard. Null with a
  // locator = waiting for ops. drizzle/0013_tracking_verification.sql.
  trackingVerifiedAt: timestamp("tracking_verified_at", { withTimezone: true }),
  trackingVerifiedBy: text("tracking_verified_by"),
  // Identity of THIS tracking submission, new on every submit. Ops review acts
  // on the submission it showed, never on "whatever the order holds now".
  trackingSubmissionId: uuid("tracking_submission_id"),
  // 0 none, 1 reminder sent, 2 ops alerted. A stored fact, so a cron running
  // every 15 minutes cannot re-send by recomputing from age.
  trackingNudgeStage: smallint("tracking_nudge_stage").notNull().default(0),
});

export const ordersRelations = relations(orders, ({ many }) => ({
  products: many(productsOrder),
}));

export const productsOrder = pgTable("productsorder", {
  id: serial("id").primaryKey(),
  lineItemId: text("line_item").notNull(),
  orderId: text("order_id").references(() => orders.id, {
    onDelete: "cascade",
  }),
  productId: text("product_id").notNull(),
  title: text("title").notNull(),
  variant_title: text("variant_title").notNull(),
  variant_id: text("variant_id").notNull(),
  price: text("price").notNull(),
  quantity: integer("quantity").notNull(),
  changed: boolean("changed").notNull(),
  action: text("action"),
  reason: text("reason"),
  notes: text("notes"),
  new_variant_title: text("new_variant_title"),
  new_variant_id: text("new_variant_id"),
  confirmed: boolean("confirmed"),
  return_id: text("return_id"),
  refunded: boolean("refunded"),
  credit: boolean("credit"),
  // `gift_card_id` stays in the table for history and is deliberately not
  // modelled (S3 R4): it was write-only and, until 2026-08-24, stamped across
  // orders by variant (see memory "gift card stamp"). Only the one-shot
  // reconciliation reads it, by name (scripts/reconcile-legacy.ts).
  return_line_item_id: text("return_line_item_id"),
  transaction_id: text("transaction_id"),
  transaction_amount: text("transaction_amount"),
});

export const productsOrderRelations = relations(productsOrder, ({ one }) => ({
  order: one(orders, {
    fields: [productsOrder.orderId],
    references: [orders.id],
  }),
}));

/**
 * The Correos label PDF, kept so it can be sent again.
 *
 * Correos returns the PDF exactly once, in the `<Fichero>` of the PreRegistro
 * response, and we used to throw it away and keep only the tracking string.
 * That made a lost confirmation email unrecoverable: the only way to put a
 * label back in a customer's hands was to register a WHOLE NEW PARCEL. During
 * the August 2026 email outage that cost five real registrations for two
 * customers, and it permanently desynced the warehouse — an Amphora EXTERNAL
 * return pins its `carrier_number` at approval and will not accept a new one
 * (see docs + the amphora-pins-carrier-number note), so the new label the
 * customer holds no longer matches the parcel Algete is expecting.
 *
 * DELIBERATELY ITS OWN TABLE, NOT A COLUMN ON `orders`. Drizzle's
 * `db.query.orders.findFirst()` builds an explicit column list from this file
 * and selects EVERY declared column, so a ~139KB base64 PDF on `orders` would
 * be read on every order lookup in the portal. It is also intentionally not
 * wired into `ordersRelations`: nothing should be able to pull it in with a
 * casual `with:`.
 *
 * History is kept (one row per registration, newest wins) so a re-registered
 * parcel does not erase the label the customer may already be holding.
 */
export const returnLabels = pgTable(
  "return_labels",
  {
    id: serial("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    // The Correos CodEnvio this PDF is the label for. Not unique: a
    // re-registration is a different parcel and gets its own row.
    trackingNumber: text("tracking_number").notNull(),
    // Base64 as Correos hands it over, ready to attach to a Postmark message.
    pdfBase64: text("pdf_base64").notNull(),
    // F4 (drizzle/0017): the shipment this label belongs to. NULL only for
    // labels made before the lifecycle existed (one per order then).
    shipmentId: uuid("shipment_id"),
    // F4-4a (drizzle/0018): the parcel this label is for; legacy labels are
    // bound by the cutover's census decision.
    registrationId: uuid("registration_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("return_labels_order_id_idx").on(table.orderId),
  ]
);

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  hashedPassword: text("hashed_password").notNull(),
});

/**
 * Return/exchange shipping fee per destination country and parcel weight.
 *
 * One row per (ISO-2 country, weight band), plus the same bands under
 * country_code = '*' that every unlisted or unrecognised country falls back
 * to. Amounts are integer cents — never floats, which is how you end up
 * charging 4.199999999.
 *
 * `max_grams` is the INCLUSIVE upper bound of the band. Bands for a country
 * must be contiguous from zero, and the heaviest one carries
 * UNBOUNDED_MAX_GRAMS so that no parcel can ever fall through unpriced —
 * a parcel with no matching band would otherwise resolve to a zero fee.
 *
 * Weight matters because the carrier prices by it, steeply: a 2.5kg return
 * from the US costs 86.97 EUR against 21.53 EUR for the same parcel under
 * 1kg. Before this column the whole table charged the sub-1kg price at every
 * weight, which was accurate for the ~86% of parcels under a kilo and badly
 * wrong for multi-garment baskets.
 */
export const shippingFees = pgTable(
  "shipping_fees",
  {
    countryCode: text("country_code").notNull(),
    maxGrams: integer("max_grams").notNull(),
    returnFeeCents: integer("return_fee_cents").notNull(),
    exchangeFeeCents: integer("exchange_fee_cents").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.countryCode, table.maxGrams] }),
  ]
);

/**
 * Failed order-lookup attempts, for rate limiting.
 *
 * Only FAILURES are recorded — a wrong order number or a non-matching email.
 * A successful lookup writes nothing, so a customer who finds their order is
 * never penalised, and the count measures exactly the guessing behaviour we
 * care about.
 *
 * Rows are pruned opportunistically once they fall outside the window (see
 * db/lookupAttempts.ts), so the table stays bounded without a cron job.
 */
export const lookupAttempts = pgTable(
  "lookup_attempts",
  {
    id: serial("id").primaryKey(),
    ip: text("ip").notNull(),
    attemptedAt: timestamp("attempted_at").defaultNow().notNull(),
  },
  (table) => [
    // The only query is "count rows for this ip since T", so index both.
    index("lookup_attempts_ip_attempted_at_idx").on(
      table.ip,
      table.attemptedAt
    ),
  ]
);

/**
 * Durable ops-alert outbox (drizzle/0004_ops_alerts.sql).
 *
 * `alertOps` is best effort; a row here is retried until Postmark accepts it.
 * `dedupe_key` is the producer's explicit identity for the condition, so a
 * condition seen on every cron run is one alert. `accepted_at` is set only on
 * a Postmark 200; `last_attempt_at` doubles as the dispatch lease.
 */
export const opsAlerts = pgTable("ops_alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  lastError: text("last_error"),
});

/**
 * Short receipts (drizzle/0005_receipt_shortfalls.sql): one row per
 * (Amphora return, SKU) the warehouse counted short. Opened, resolved and
 * reopened by actions/receiptShortfallSweep.ts; alerts go through ops_alerts
 * under `shortfall:<id>:open<reopenCount>:stage1|stage2`.
 */
export const receiptShortfalls = pgTable(
  "receipt_shortfalls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    amphoraReturnId: text("amphora_return_id").notNull(),
    orderId: text("order_id").notNull(),
    sku: text("sku").notNull(),
    shopifyReturnIds: jsonb("shopify_return_ids").$type<string[]>().notNull().default([]),
    declaredQty: integer("declared_qty").notNull(),
    receivedQty: integer("received_qty").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    alertStage: smallint("alert_stage").notNull().default(0),
    firstAlertAcceptedAt: timestamp("first_alert_accepted_at", { withTimezone: true }),
    reopenCount: integer("reopen_count").notNull().default(0),
    /** F4-4a [F8]: the parcel the case is about; every OPEN case has one (0018/0019). */
    registrationId: uuid("registration_id"),
    /** Set by an operator's resolution (registration-ops resolve-shortfall); NULL when an observation resolved it. */
    resolvedBy: text("resolved_by"),
    resolutionEvidence: jsonb("resolution_evidence"),
  },
  // F4-4a (Codex F14): a case is keyed by its PARCEL and SKU; the pre-parcel
  // (Amphora record, SKU) key now holds only for unbound, resolved history.
  (table) => [
    uniqueIndex("receipt_shortfalls_registration_sku_uq").on(table.registrationId, table.sku).where(sql`registration_id IS NOT NULL`),
    uniqueIndex("receipt_shortfalls_history_return_sku_uq").on(table.amphoraReturnId, table.sku).where(sql`registration_id IS NULL`),
  ]
);

/**
 * The customer's agreement for one submission (drizzle/0006_return_submissions.sql),
 * saved before checkout from lib/agreement.ts. Written and transitioned by
 * db/submissions.ts only.
 */
export const returnSubmissions = pgTable("return_submissions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: text("order_id").notNull(),
  state: text("state").notNull().default("awaiting_payment"),
  tender: text("tender").notNull(),
  returnMethod: text("return_method").notNull(),
  currency: text("currency").notNull().default("EUR"),
  returnLegCents: integer("return_leg_cents").notNull(),
  outboundLegCents: integer("outbound_leg_cents").notNull(),
  chargedFeeCents: integer("charged_fee_cents").notNull(),
  returnedValueCents: integer("returned_value_cents").notNull(),
  replacementValueCents: integer("replacement_value_cents").notNull(),
  netCents: integer("net_cents").notNull(),
  stripeChargeCents: integer("stripe_charge_cents").notNull(),
  waivedCents: integer("waived_cents").notNull(),
  owedCents: integer("owed_cents").notNull(),
  residualCents: integer("residual_cents").notNull(),
  stripeSessionId: text("stripe_session_id").unique(),
  stripePaymentIntent: text("stripe_payment_intent"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  // S2 (drizzle/0007): who owns the submission's external effects — the
  // settlement ledger or a customer cancellation. Taken by conditional UPDATE.
  holder: text("holder"),
  /** F4-4a: the registration command that owns a 'cancellation' hold (null: the customer's own cancel). */
  holderCommand: uuid("holder_command"),
  holderSince: timestamp("holder_since", { withTimezone: true }),
  // 'legacy': recorded at admission from rows confirmed before S1 (D1).
  provenance: text("provenance").notNull().default("agreed"),
  // Bumped by every admission; the compare-and-set that serialises them.
  admissionSeq: integer("admission_seq").notNull().default(0),
  // F4 (drizzle/0017). `processing`: intent recorded, Shopify return not yet
  // created; `failed`: the lifecycle refused, a human decides.
  processingAt: timestamp("processing_at", { withTimezone: true }),
  failedAt: timestamp("failed_at", { withTimezone: true }),
  failedReason: text("failed_reason"),
  shopifyReturnId: text("shopify_return_id"),
  commandId: uuid("command_id"),
  lifecycleGeneration: integer("lifecycle_generation").notNull().default(0),
  workflowRunId: text("workflow_run_id"),
  // T7 §5: when lifecycle recovery last checked it (fair rotation).
  lifecycleCheckedAt: timestamp("lifecycle_checked_at", { withTimezone: true }),
  // F4-2 (drizzle/0020). R6/Q1: the payment this submission was paid with
  // (many submissions may share one); 'paid' | 'free' once accepted.
  paymentId: uuid("payment_id"),
  paymentProvenance: text("payment_provenance"),
  // R5/Q2: the Checkout session's URL (command replay) and its stored expiry.
  stripeSessionUrl: text("stripe_session_url"),
  stripeSessionExpiresAt: timestamp("stripe_session_expires_at", { withTimezone: true }),
  // §6: the audited failed → cancelled release.
  cancelledBy: text("cancelled_by"),
  cancelEvidence: text("cancel_evidence"),
  // F4-3 R2-9: auto-approve's rotation over submissions.
  lastSettleCheckAt: timestamp("last_settle_check_at", { withTimezone: true }),
});

/** F4-2 R6 (drizzle/0020): one row per Stripe PaymentIntent an order paid us with. */
export const orderPayments = pgTable("order_payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: text("order_id").notNull(),
  stripePaymentIntent: text("stripe_payment_intent").notNull().unique(),
  provenance: text("provenance").notNull(),
  evidence: jsonb("evidence"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// F4 (drizzle/0017): the physical return of ONE submission.
export const returnShipments = pgTable("return_shipments", {
  id: uuid("id").primaryKey().defaultRandom(),
  submissionId: uuid("submission_id").notNull().unique(),
  orderId: text("order_id").notNull(),
  method: text("method").notNull(),
  // F4-4a (drizzle/0018): the parcel this submission travels in. The physical
  // facts (Amphora ids, locator, carrier, status) are the registration's.
  registrationId: uuid("registration_id").notNull(),
  lastTrackingKey: text("last_tracking_key"),
  lastTrackingLocator: text("last_tracking_locator"),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  // T9.5: the sender and parcel the agreement check verified (Correos reads only this).
  booking: jsonb("booking"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// F4 (drizzle/0017): one row per external call the lifecycle makes.
export const shipmentEffects = pgTable(
  "shipment_effects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Exactly one owner (drizzle/0020): a shipment, or — for a milestone
    // email (F4-3 R8) — a registration with its order.
    shipmentId: uuid("shipment_id"),
    registrationId: uuid("registration_id"),
    orderId: text("order_id"),
    kind: text("kind").notNull(),
    commandKey: text("command_key").notNull().default(""),
    // The lane's plan order (NULL: created by the run when it decided to).
    seq: smallint("seq"),
    state: text("state").notNull().default("undispatched"),
    generation: integer("generation"),
    claimToken: uuid("claim_token"),
    request: jsonb("request"),
    externalId: text("external_id"),
    evidence: jsonb("evidence"),
    lastError: text("last_error"),
    resolution: text("resolution"),
    resolvedBy: text("resolved_by"),
    // T9.3: one id per operator decision; adoption is fenced by it.
    resolutionId: uuid("resolution_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    outcomeAt: timestamp("outcome_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // T7 §1c: the confirmation's domain writes landed.
    appliedAt: timestamp("applied_at", { withTimezone: true }),
  },
  (t) => ({ commandUq: unique("shipment_effects_command_uq").on(t.shipmentId, t.kind, t.commandKey) })
);

// F4 (drizzle/0017): each tracking number a SELF customer submits.
export const trackingAttempts = pgTable("tracking_attempts", {
  id: uuid("id").primaryKey().defaultRandom(),
  shipmentId: uuid("shipment_id").notNull(),
  locator: text("locator").notNull(),
  carrier: text("carrier").notNull(),
  carrierUrl: text("carrier_url").notNull(),
  state: text("state").notNull().default("submitted"),
  // F4-4a: portal | legacy_order | amphora_override (drizzle/0018).
  source: text("source").notNull().default("portal"),
  decidedBy: text("decided_by"),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  // F4-2 (drizzle/0020): the normalised number (whitespace removed, upper-case)
  // whose claim outlives the attempt until an operator releases it (Q6).
  numberKey: text("number_key").generatedAlwaysAs(sql`upper(regexp_replace(locator, '\\s', '', 'g'))`),
  supersededBy: uuid("superseded_by"),
  supersededAt: timestamp("superseded_at", { withTimezone: true }),
  numberReleasedAt: timestamp("number_released_at", { withTimezone: true }),
  numberReleasedBy: text("number_released_by"),
  numberReleaseEvidence: text("number_release_evidence"),
});

export const submissionLines = pgTable(
  "submission_lines",
  {
    submissionId: uuid("submission_id").notNull(),
    productsorderId: integer("productsorder_id").notNull(),
    shopifyLineItemId: text("shopify_line_item_id").notNull(),
    quantity: integer("quantity").notNull(),
    action: text("action").notNull(),
    newVariantId: text("new_variant_id"),
    reason: text("reason"),
    notes: text("notes"),
    returnedCents: integer("returned_cents").notNull(),
    replacementCents: integer("replacement_cents").notNull(),
    payCents: integer("pay_cents").notNull(),
    stripeFundedCents: integer("stripe_funded_cents").notNull(),
    fulfillmentLineItemId: text("fulfillment_line_item_id"),
    returnLineItemId: text("return_line_item_id"),
    // S2: every effect this line needs is done.
    settledAt: timestamp("settled_at", { withTimezone: true }),
    // S2: read from the Shopify return at admission and frozen.
    reverseFulfillmentLineItemId: text("reverse_fulfillment_line_item_id"),
    // T9.1: the submission's state, carried by a cascading foreign key; the
    // partial UNIQUE `submission_lines_one_holder` reads it (drizzle/0017).
    submissionState: text("submission_state").notNull(),
    // T9.5: the SKU frozen with the Shopify return.
    sku: text("sku"),
    // T9.6: the replacement's title, written at proposal.
    newVariantTitle: text("new_variant_title"),
  },
  (table) => [
    primaryKey({ columns: [table.submissionId, table.productsorderId] }),
  ]
);

/**
 * One row per external effect of settling a submission (drizzle/0007). Written
 * by lib/settlement/ledger.ts only; see the S2 plan for the lifecycle.
 */
export const settlementOperations = pgTable("settlement_operations", {
  id: uuid("id").primaryKey(),
  submissionId: uuid("submission_id").notNull(),
  kind: text("kind").notNull(),
  scopeKey: text("scope_key").notNull().unique(),
  members: integer("members").array().notNull().default([]),
  after: uuid("after"),
  request: jsonb("request").notNull(),
  amountCents: integer("amount_cents").notNull().default(0),
  currency: text("currency").notNull().default("EUR"),
  state: text("state").notNull().default("pending"),
  attempt: integer("attempt").notNull().default(0),
  // Worker fence (0008): moves on every claim/takeover; `attempt` is the
  // financial attempt and moves only when a new send is proven safe.
  leaseGen: integer("lease_gen").notNull().default(0),
  owner: uuid("owner"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
  effectRef: text("effect_ref"),
  evidence: jsonb("evidence"),
  error: text("error"),
  resolvedBy: text("resolved_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * How each line of an exchange order WE created was funded (drizzle/0007).
 * Written in the same statement that marks its `exchange_order` op done.
 */
export const replacementLines = pgTable(
  "replacement_lines",
  {
    exchangeOperationId: uuid("exchange_operation_id").notNull(),
    sourceSubmissionId: uuid("source_submission_id").notNull(),
    sourceProductsorderId: integer("source_productsorder_id").notNull(),
    orderId: text("order_id").notNull(),
    lineItemId: text("line_item_id").notNull().unique(),
    variantId: text("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    stripeFundedCents: integer("stripe_funded_cents").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.exchangeOperationId, table.sourceProductsorderId] }),
  ]
);

/**
 * D3 (S3, drizzle/0009): a human's decision of the action on a line whose
 * action was NULL, written in the same statement that sets it
 * (scripts/set-line-action.ts). One per line.
 */
export const lineActionDecisions = pgTable("line_action_decisions", {
  id: serial("id").primaryKey(),
  productsorderId: integer("productsorder_id").notNull().unique(),
  action: text("action").notNull(),
  newVariantId: text("new_variant_id"),
  decidedBy: text("decided_by").notNull(),
  evidence: text("evidence").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

// S3, drizzle/0010 — Santi's approval of a legacy payment, with the amount he
// stated. Written with the accepted submission that pays it; admission's
// authority to pay that line on a return that is no longer OPEN.
export const settlementApprovals = pgTable("settlement_approvals", {
  productsorderId: integer("productsorder_id").primaryKey(),
  submissionId: uuid("submission_id").notNull(),
  basis: text("basis").notNull(),
  amountCents: integer("amount_cents").notNull(),
  capCents: integer("cap_cents").notNull(),
  approvedBy: text("approved_by").notNull(),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
});

// S3, drizzle/0011 — identity the reconciliation records as data.
export const reconciliationEffectDecisions = pgTable("reconciliation_effect_decisions", {
  effectId: text("effect_id").primaryKey(),
  verdict: text("verdict").notNull(),
  productsorderId: integer("productsorder_id"),
  decidedBy: text("decided_by").notNull(),
  evidence: text("evidence").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

export const legacyReplacementOrders = pgTable("legacy_replacement_orders", {
  orderId: text("order_id").primaryKey(),
  sourceOrderId: text("source_order_id"),
  foundBy: text("found_by").notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
});

export const replacementFundingDecisions = pgTable("replacement_funding_decisions", {
  id: serial("id").primaryKey(),
  orderId: text("order_id").notNull(),
  sourceProductsorderId: integer("source_productsorder_id").notNull(),
  stripeSessionId: text("stripe_session_id").notNull(),
  sessionAmountCents: integer("session_amount_cents").notNull(),
  fundedCents: integer("funded_cents").notNull(),
  decidedBy: text("decided_by").notNull(),
  evidence: text("evidence").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

/** drizzle/0012: an operator voided a reconciled record built on a foreign return. */
export const reconciliationVoids = pgTable("reconciliation_voids", {
  submissionId: uuid("submission_id").primaryKey(),
  returnId: text("return_id").notNull(),
  returnOrderId: text("return_order_id").notNull(),
  voidedBy: text("voided_by").notNull(),
  evidence: text("evidence").notNull(),
  voidedAt: timestamp("voided_at", { withTimezone: true }).notNull().defaultNow(),
});

export const legacyReplacementCensus = pgTable("legacy_replacement_census", {
  id: serial("id").primaryKey(),
  ordersFound: integer("orders_found").notNull(),
  runBy: text("run_by").notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── F4-4a (drizzle/0018): parcel registrations ─────────────────────────────

/** An operator's parcel decision (registration-ops decide/link). */
export const parcelDecisions = pgTable("parcel_decisions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: text("order_id").notNull(),
  payload: jsonb("payload").notNull(),
  decidedBy: text("decided_by").notNull(),
  evidence: jsonb("evidence").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The physical parcel: one Amphora record and/or one label. */
export const parcelRegistrations = pgTable("parcel_registrations", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: text("order_id").notNull(),
  origin: text("origin").notNull(),
  state: text("state").notNull().default("live"),
  decisionId: uuid("decision_id"),
  amphoraReturnId: text("amphora_return_id").unique(),
  amphoraExternalId: text("amphora_external_id").unique(),
  locator: text("locator"),
  carrier: text("carrier"),
  carrierUrl: text("carrier_url"),
  status: text("status"),
  receivedItems: jsonb("received_items").$type<Record<string, number>>(),
  receivedObservedAt: timestamp("received_observed_at", { withTimezone: true }),
  awaitingRegistrationSince: timestamp("awaiting_registration_since", { withTimezone: true }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  supersededBy: uuid("superseded_by"),
  supersededAt: timestamp("superseded_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // F4-3 R1 (drizzle/0020): the version every Amphora-fact write CASes on.
  factVersion: integer("fact_version").notNull().default(0),
  refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
  statusException: text("status_exception"),
  providerStatus: text("provider_status"),
  receivedAt: timestamp("received_at", { withTimezone: true }),
});

export const registrationLinks = pgTable(
  "registration_links",
  {
    registrationId: uuid("registration_id").notNull(),
    submissionId: uuid("submission_id").notNull(),
    orderId: text("order_id").notNull(),
    shopifyReturnId: text("shopify_return_id"),
    decidedBy: text("decided_by").notNull(),
    decisionId: uuid("decision_id"),
    evidence: jsonb("evidence"),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.registrationId, t.submissionId] })]
);

export const parcelLines = pgTable(
  "parcel_lines",
  {
    registrationId: uuid("registration_id").notNull(),
    registrationState: text("registration_state").notNull(),
    orderId: text("order_id").notNull(),
    productsorderId: integer("productsorder_id").notNull(),
    submissionId: uuid("submission_id"),
    shopifyReturnLineItemId: text("shopify_return_line_item_id").notNull(),
    sku: text("sku").notNull(),
    quantity: integer("quantity").notNull(),
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.registrationId, t.productsorderId] })]
);

export const receiptReservations = pgTable("receipt_reservations", {
  productsorderId: integer("productsorder_id").primaryKey(),
  registrationId: uuid("registration_id").notNull(),
  orderId: text("order_id").notNull(),
  sku: text("sku").notNull(),
  units: integer("units").notNull(),
  source: text("source").notNull(),
  decidedBy: text("decided_by"),
  evidence: jsonb("evidence"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const orderReturnSnapshots = pgTable("order_return_snapshots", {
  orderId: text("order_id").primaryKey(),
  orderColumns: jsonb("order_columns").notNull(),
  labels: jsonb("labels").notNull(),
  takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
});

export const notificationHistory = pgTable("notification_history", {
  orderId: text("order_id").primaryKey(),
  registrationId: uuid("registration_id"),
  key: text("key"),
  locator: text("locator"),
  nudgeStage: smallint("nudge_stage").notNull(),
  source: text("source").notNull(),
  copiedAt: timestamp("copied_at", { withTimezone: true }).notNull().defaultNow(),
  // F4-3 R8 (drizzle/0020): who bound this row to its registration.
  boundBy: text("bound_by"),
  boundAt: timestamp("bound_at", { withTimezone: true }),
});

export const parcelInvestigations = pgTable("parcel_investigations", {
  id: uuid("id").primaryKey().defaultRandom(),
  subjectKey: text("subject_key").notNull(),
  registrationId: uuid("registration_id"),
  submissionId: uuid("submission_id"),
  productsorderId: integer("productsorder_id"),
  orderId: text("order_id").notNull(),
  cause: text("cause").notNull(),
  detail: text("detail"),
  blockedSince: timestamp("blocked_since", { withTimezone: true }).notNull(),
  alertStage: smallint("alert_stage").notNull().default(0),
  firstAlertAcceptedAt: timestamp("first_alert_accepted_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolution: text("resolution"),
  resolutionRef: text("resolution_ref"),
  resolvedBy: text("resolved_by"),
  resolutionEvidence: jsonb("resolution_evidence"),
});

export const lineDispositions = pgTable("line_dispositions", {
  productsorderId: integer("productsorder_id").primaryKey(),
  orderId: text("order_id").notNull(),
  disposition: text("disposition").notNull(),
  evidence: jsonb("evidence").notNull(),
  decidedBy: text("decided_by").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

/** F4-4a R3-3 (Codex F3): the residual classification of every unowned confirmed row (drizzle/0018). */
export const residualCensus = pgTable("residual_census", {
  productsorderId: integer("productsorder_id").primaryKey(),
  orderId: text("order_id").notNull(),
  admits: boolean("admits").notNull(),
  basis: text("basis"),
  capCents: integer("cap_cents"),
  class: text("class").notNull(),
  reason: text("reason"),
  classifiedBy: text("classified_by").notNull(),
  classifiedAt: timestamp("classified_at", { withTimezone: true }).notNull().defaultNow(),
});

export const parcelDispositions = pgTable("parcel_dispositions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: text("order_id").notNull(),
  subjectKind: text("subject_kind").notNull(),
  subjectId: text("subject_id").notNull(),
  disposition: text("disposition").notNull(),
  evidence: jsonb("evidence").notNull(),
  decidedBy: text("decided_by").notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

export const cutoverEvidence = pgTable("cutover_evidence", {
  id: uuid("id").primaryKey().defaultRandom(),
  orderId: text("order_id").notNull(),
  subjectKind: text("subject_kind").notNull(),
  subjectId: text("subject_id").notNull(),
  payload: jsonb("payload").notNull(),
  readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
});

export const registrationCommands = pgTable("registration_commands", {
  id: uuid("id").primaryKey().defaultRandom(),
  registrationId: uuid("registration_id").notNull(),
  orderId: text("order_id").notNull(),
  kind: text("kind").notNull(),
  members: uuid("members").array().notNull(),
  state: text("state").notNull().default("undispatched"),
  claimToken: uuid("claim_token"),
  dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
  outcome: jsonb("outcome"),
  outcomeAt: timestamp("outcome_at", { withTimezone: true }),
  decidedBy: text("decided_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// APPLYING SCHEMA CHANGES — do NOT run `npx drizzle-kit push:pg`.
//
// There is no `drizzle/` directory and no committed migration history, so
// `push` has nothing to diff against except whatever production happens to be
// right now. This database also holds tables that are not modelled in this
// file, so `push` reads them as drift and proposes DROPs on live data.
//
// Write the DDL by hand instead. See the migration section of README.md for
// the statements applied so far and the pattern to follow.
