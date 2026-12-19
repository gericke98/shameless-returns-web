# Shameless Returns

A Next.js application for managing product returns and exchanges in an e-commerce environment.

## Features

- Product return management
- Exchange processing
- Stock tracking
- Order management
- Real-time inventory updates

## Tech Stack

- Next.js 14
- TypeScript
- Tailwind CSS
- Drizzle ORM
- PostgreSQL

## Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/gericke98/shameless-returns-web.git
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Set up your environment variables:
   Create a `.env` file in the root directory with the following variables:
   ```
   DATABASE_URL=your_database_url
   ```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `CRON_SECRET` | Shared secret every cron route checks as `Authorization: Bearer $CRON_SECRET`. **Load-bearing: unset means every cron 401s and silently stops running** — the auto-approve and Amphora-sync routes are public (middleware matches only `/dashboard` and `/login`), so this is the only thing in front of them. Unset closes them rather than opening them, by design. It has been missing from this production environment before; a blank value counts as unset. |
| `AUTO_APPROVE_ENABLED` | Set to `true` to let the hourly auto-approve cron actually pay. Anything else (including unset) makes it a dry run that logs what it would have settled. |
| `AUTO_APPROVE_GRACE_DAYS` | Days after Amphora's `time_received` before a return may settle. Default `2`. |
| `AUTO_APPROVE_MAX_PER_RUN` | Lines settled per daily run. Default `25`. |
| `TRACKING_EMAILS_ENABLED` | Set to `true` to let the daily tracking cron actually email customers. Anything else (including unset) makes it a dry run that logs what it would have sent. |
| `TRACKING_MAX_EMAILS_PER_RUN` | Emails sent per hourly run. Default `20`. A backstop in case the seeding step was never run. |

### Enabling the tracking-sync cron

Order matters and is not negotiable:

1. Apply the tracking-state migration (`last_tracking_key` / `last_tracking_locator` on `orders`) to production. **DDL before deploy.**
2. Deploy. `TRACKING_EMAILS_ENABLED` is unset, so the cron runs on schedule and mails nobody.
3. Read one dry run's output.
4. Seed the existing parcels, so the first live run doesn't treat every parcel's current position as fresh news:

   ```bash
   curl -H "Authorization: Bearer $CRON_SECRET" "https://<host>/api/cron/tracking-sync?seed=1"
   ```

   Run this against the **production** host. Preview deployments share the
   production database, so seeding from a preview URL writes the same rows.

   **Seeding records `accepted` and `in_transit` only.** Parcels already
   delivered are left unseeded on purpose: they are unsettled, their customers
   were never told the parcel arrived, and telling them is the point of the
   feature. Those get their `received` email on the first live run — expect a
   burst of roughly that size, and size `TRACKING_MAX_EMAILS_PER_RUN`
   accordingly. Nothing earlier can fire for them, since `received` outranks
   every other milestone.

   The response reports `mode` (`seed` / `dry` / `live`), plus `total`,
   `remaining` and `lookupFailures` — a truncated run or a Correos outage is
   distinguishable from a quiet hour only by those.

5. Only then set `TRACKING_EMAILS_ENABLED=true` and redeploy.

Skipping step 4 is what the per-run cap (`TRACKING_MAX_EMAILS_PER_RUN`) exists to survive.

## Getting Started

1. Run the development server:

   ```bash
   npm run dev
   ```

2. Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

Schema changes are applied by hand, not with `drizzle-kit push:pg` — see the
migration section below for why and for the statements applied so far.

## Development

- The application uses Next.js App Router
- Components are built with TypeScript and Tailwind CSS
- Database operations are handled through Drizzle ORM
- Real-time updates are managed through server actions

## Shipping fees and language switcher

### Shipping fees

Return/exchange shipping fees are rows in the `shipping_fees` table, one per
(destination country, weight band), edited by ops at
`/dashboard/shipping-fees` — no deploy required. Each row has a country code,
a `max_grams` upper bound, and a return and exchange fee in integer cents. The
`*` rows are the fallback for any country without its own (see
`feesForCountry` in `lib/fees.ts`); if `*` is missing too, the fee resolves to
zero rather than `NaN`.

Fees come from the carrier tariff committed at `data/return-tariff.csv` and
are applied with `scripts/seed-shipping-fees-by-country.ts`. The CSV is the
source of truth in the repo, so a price change is a reviewable diff and the
values behind any past charge are recoverable from git history. It carries the
carrier's own cost alongside each fee, which is what makes the margin on a row
auditable.

**The fee is the carrier's cost rounded up to the whole euro.** No tiers, no
subsidy, no anchor — which is what keeps it honest under the two orderings
that matter: a heavier parcel is never cheaper than a lighter one, and a
costlier destination is never cheaper than a cheaper one. Both are asserted in
`tests/shippingFeeCoverage.test.ts`. An earlier scheme banded the ≤1 kg fee
into four tiers and added the carrier's increment on top; the flattening let a
costlier destination come out cheaper, which is a class of bug this rule does
not have.

**An exchange is charged for two journeys**, because it is two: the customer's
parcel back, and the replacement out. So `exchange fee = return fee + outbound
delivery`, where the outbound leg is the store's own published delivery price
for that zone, pulled from Shopify's delivery profiles into
`data/outbound-rates.csv`. It is a flat per-zone price, so the gap between the
return and exchange fee is identical at every weight — asserted, along with
reconciliation against that file.

This also makes the two paths cost the same. In Italy an exchange is €18.20,
and returning then reordering is €11.00 + €7.20 delivery = €18.20, so the
pricing no longer nudges customers toward one or the other. Before this,
exchanges were charged €1 *less* than returns despite being twice the freight,
which left every one of them short by a whole delivery — €6.10 on average.

`country_code` is really a **zone** key, not strictly an ISO-2 country. For
almost every destination the two coincide; Spain is the exception, because it
is one country and several carrier zones:

| Zone | Postal prefixes | ≤1 kg |
|---|---|---:|
| `ES` | everything else | €5 |
| `ES-IB` | 07 | €9 |
| `ES-CN` | 35, 38 | €22 |
| `ES-CM` | 51, 52 | €45 |

`resolveZone` (`lib/zones.ts`) maps a delivery address to one of these; every
fee lookup goes through it. Two digits is all the tariff can distinguish — 07
covers Mallorca as well as the minor Balearics, and both Canarian provinces
hold a major island and minor ones — so where a prefix spans two tariff rows
the CSV carries the dearer one, keeping every row at or above cost. A Spanish
address with an unparseable postcode resolves to peninsular.

The postcode it reads is the **collection** address, not the original delivery
address. On a return the customer is the sender — the Correos request puts
`shipping_zip` in `<Remitente>` and the warehouse in `<Destinatario>` — so the
carrier prices the journey from wherever it collects the parcel, and the fee
follows the same field. That `updateData` lets the customer change it is
correct, not a gap: someone who has moved to Madrid genuinely ships from
Madrid and genuinely costs the peninsular rate. This is unlike
`shippingCountry`, which the address form keeps read-only because it picks the
carrier and the return lane.

The same prefixes appear independently in `requiresCustomsData`
(`actions/shipping.ts`), which decides whether a CN23 customs block is needed
— `35/38/51/52` but not `07`, since the Balearics are inside the EU customs
territory while the Canaries and the enclaves are not.

The `*` fallback is derived as the most expensive fee at each band rather than
chosen, so it cannot go stale when the carrier republishes. It is deliberately
the worst case: an unpriced market should announce itself, not bleed quietly.
The cost of that is Andorra, which is road-adjacent to Spain and would
realistically be cheap, but appears in neither tariff tab and so inherits
Israel's prices. It has never received an order.

Weight matters because the carrier prices by it, steeply — a 2.5 kg return
from the US costs €86.97 against €21.53 for the same parcel under a kilo.
`max_grams` is the band's **inclusive** upper bound, bands are contiguous from
zero, and the heaviest carries `UNBOUNDED_MAX_GRAMS` so no parcel can fall
through unpriced. `tests/shippingFeeCoverage.test.ts` fails the build if a
destination is missing, has no unbounded band, or gets cheaper as it gets
heavier.

The parcel's weight is summed by `parcelGrams` (`lib/basket.ts`) from the
catalogue weight of the items the customer selected — the originals they ship
back, not an exchange replacement, which travels separately. Weights come from
the current variant via `inventoryItem.measurement.weight`, never from
`line_items[].grams`: Shopify freezes that onto the line at purchase time, so
it still reports whatever the catalogue said when the order was placed. A
variant that has since been deleted falls back to `FALLBACK_ITEM_GRAMS` rather
than zero — zero would make an unknown item *reduce* the fee.

The old `NEXT_PUBLIC_SHIPPING_RETURN_COST` and
`NEXT_PUBLIC_SHIPPING_EXCHANGE_COST` environment variables are **gone**.
Nothing under `app/`, `components/`, `lib/`, `actions/`, or `db/` reads them
anymore — the only remaining reference is `scripts/seed-shipping-fees.ts`,
which is superseded and already refuses to run because those variables no
longer exist in any environment. Do not resurrect it: it writes a single
unbounded band per country at one flat price, which would erase both the
per-country and the per-weight rows.

### Applying the weight-band migration

`shipping_fees` gained `max_grams` and its primary key moved from
`country_code` to `(country_code, max_grams)`. Apply this before deploying:

```sql
-- Existing rows become the unbounded top band, so prices do not change until
-- the narrower bands are seeded.
ALTER TABLE shipping_fees
  ADD COLUMN max_grams integer NOT NULL DEFAULT 2147483647;

ALTER TABLE shipping_fees DROP CONSTRAINT shipping_fees_pkey;
ALTER TABLE shipping_fees ADD PRIMARY KEY (country_code, max_grams);

-- Every future row must state its band explicitly.
ALTER TABLE shipping_fees ALTER COLUMN max_grams DROP DEFAULT;
```

Then seed: `npx tsx scripts/seed-shipping-fees-by-country.ts --dry-run` to
review, then without the flag to write.

**Order matters.** Reads stay compatible across the migration — the old code
does `SELECT *` and ignores the extra column — but the currently deployed
`saveShippingFee` upserts with `target: country_code`, which stops matching
the primary key the moment it changes. Between running the SQL and deploying,
the ops dashboard's Save button will fail. Migrate and deploy together, or
accept that window.

The Stripe charge is derived server-side from this table (see
`actions/payments.ts`), so the browser can no longer influence the amount
charged.

Money is stored as integer cents everywhere. `centsToEuros` (`lib/fees.ts`)
and `formatEuros` (`lib/i18n/index.ts`) are the two helpers a cents value
should go through to become a euro amount for display. There is one further
conversion, `toEuros` in `app/dashboard/shipping-fees/FeesTable.tsx`, which
formats the fee inputs in the internal admin table. Do not add any more ad hoc
`/ 100` or `.toFixed(2)` conversions.

### Applying the payment-intent migration

`orders` gains `stripe_payment_intent`, so a return cancellation can refund
the customer's card without a human searching Stripe by hand. Apply this
before deploying the code that reads the column:

```sql
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_payment_intent text;
```

Nullable with no backfill: existing rows simply hold no intent. The refund
path (`actions/refundPayment.ts`) falls back to listing Checkout Sessions by
the order's email for anything booked before this column existed — Stripe's
Search API does not cover Checkout Sessions, and the metadata set at checkout
time is never copied onto the PaymentIntent, so listing is the only recovery
route for pre-migration orders.

**Status: applied to production 2026-08-12.** Run against the Neon database
`ShamelessReturns` (the project holds a second database on the same branch —
this is the one the app uses). 559 rows before and after, all holding null in
the new column, which is the expected state: nothing backfills it and only new
payments write it.

### Language switcher (ES/EN)

The customer portal and its transactional emails are available in Spanish
and English. The active locale is stored in a cookie
(`LOCALE_COOKIE` / `lib/i18n/index.ts`) and, server-side, `returnFunction`
(`actions/return.ts`) writes it to `orders.locale` at return time so the
transactional email can later be sent in the customer's language even from
a context with no cookies (e.g. the Stripe webhook).

To add a language:

1. Add the new locale code to `LOCALES` in `lib/i18n/index.ts` (and to the
   `Locale` union type).
2. Add a dictionary file for it under `lib/i18n/` and register it in
   `dictionaries`.
3. Because `en.ts` is typed against the shape of `es.ts` (`Dictionary`), a
   dictionary that is missing a key is a **build error** (TypeScript), not
   something that silently renders `undefined` at runtime.

## Portal session (`/[id]`)

The returns portal has no accounts. Ownership is proven once, at lookup, by
order number **plus** the matching contact email — and `actions/order.ts`
`getOrder` now records that proof as a signed cookie (`return_session`) instead
of discarding it.

- **Signed with `NEXTAUTH_SECRET`.** No new env var, no table, no migration.
- **Two hours, absolute** from issue — not sliding. Long enough for a return
  including a detour to Stripe and back; short enough to bound exposure on a
  shared browser.
- **One order per session.** Looking up a second order replaces the first.
- Verified by `app/[id]/page.tsx` and by every customer-facing action. Absent,
  expired, and issued-for-another-order are treated identically, so the response
  never reveals whether an order id names a real order.

Why it exists: `orders.id` is the raw Shopify order id — sequential and
enumerable — and `/[id]` renders the customer's name, street address and phone.
Before this, possession of a guessable URL was the only credential.

Crypto lives in `lib/orderSession.ts` (pure, unit-tested) and the cookie layer in
`lib/orderAccess.ts`. Design: `docs/superpowers/specs/2026-07-27-portal-session-design.md`.

### Lookup rate limiting

The lookup is now the only door, so it is rate limited: **10 failed attempts per
IP per 15 minutes**, after which that IP is refused for the rest of the window.

- **Only failures count** — a wrong order number, or a real order number with a
  non-matching email. A successful lookup records nothing, so a customer who
  finds their order is never penalised.
- **It fails open.** If the counter cannot be read, the lookup proceeds and the
  error is logged. This is defence in depth on top of the email match; a database
  blip must never lock every customer out of returns.
- Attempts live in `lookup_attempts`, pruned opportunistically on each write, so
  the table stays bounded with no cron job.
- Caller identity prefers `x-real-ip` and `x-vercel-forwarded-for` (platform-set,
  unforgeable) over `x-forwarded-for` (client-prependable, leftmost entry only).
  An unattributable caller is allowed through rather than bucketed together.

Policy lives in `lib/rateLimit.ts` (pure, unit-tested); the counting in
`db/lookupAttempts.ts`.

**Requires a migration** — see Deploy prerequisites below.

### Three functions are deliberately NOT session-gated

**Do not "fix" this.** `updateFinalOrder`, `createShippingLabel` and
`createInternationalReturn` are each reached from two callers: `returnFunction`
(a customer, who has a session) and the Stripe webhook, which is an inbound
request from Stripe with **no cookies**, authenticated by signature
verification instead.

Adding a session check to any of them breaks every **paid** return: the payment
succeeds and the return is never created. Each carries a comment saying so.

The gate belongs on the customer entry points, which is where it is.

### Admin actions are separate

`middleware.ts` guards the `/dashboard` **routes**, but a server action is not a
route — it is an independently addressable endpoint, so rendering a button inside
`/dashboard` protects the button and not the endpoint. Admin actions call
`isAdmin()` from `lib/requireAdmin.ts`. **Any new admin action must too.**

### Applying the ops-alert outbox migration

`drizzle/0004_ops_alerts.sql` creates the `ops_alerts` table (durable ops
alerts, retried until Postmark accepts them). It is additive, but both crons
write to it, so **apply it before deploying**, against the Neon database
`ShamelessReturns`:

```sh
psql "$DATABASE_URL" -f drizzle/0004_ops_alerts.sql
```

Verify with `SELECT column_name FROM information_schema.columns WHERE
table_name = 'ops_alerts';` (8 columns). A green build is not evidence that it
ran: nothing in the deploy runs migrations.

Delivery runs from its own cron, `/api/cron/ops-alerts` (every 15 min,
`vercel.json`), independent of amphora-sync and auto-approve, which only queue.

**Status: applied to production (2026-10-30, before PR #44 deployed).**

### Applying the short-receipt migration

`drizzle/0005_receipt_shortfalls.sql` creates `receipt_shortfalls` (one row
per Amphora return + SKU the warehouse counted short). Additive. Apply **after
0004** and **before deploying** — `/api/cron/receipt-shortfalls` writes to it
every 15 minutes:

```sh
psql "$DATABASE_URL" -f drizzle/0005_receipt_shortfalls.sql
```

Verify: `SELECT count(*) FROM information_schema.columns WHERE table_name =
'receipt_shortfalls';` → 13. The first run alerts ops once for every short
receipt open today (expected: #311208, and #312246 if still unsettled).

**Status: applied to production (2026-10-30, before PR #44 deployed).**

### Applying the return-submissions migration

`drizzle/0006_return_submissions.sql` creates `return_submissions` (the terms
a customer agreed to — fee, net, Stripe charge, amount owed — saved before
checkout) and `submission_lines` (each line's share of it). Additive and
idempotent. **Apply before deploying**: checkout, the free submit and the
Stripe webhook all write to it, so without it every submission fails.

```sh
psql "$DATABASE_URL" -f drizzle/0006_return_submissions.sql
```

Verify: `SELECT count(*) FROM information_schema.columns WHERE table_name IN
('return_submissions','submission_lines');` → 34 (20 + 14), and
`SELECT indexname FROM pg_indexes WHERE tablename = 'return_submissions';`
lists `return_submissions_one_awaiting_per_order`.

Checkout sessions created by the previous deploy carry no `submission_id`.
When one is paid, the webhook confirms it as before — from the rows as they
stand — but first records that agreement as an `accepted` submission bound to
the session, so a redelivery is a no-op. It does not touch any newer checkout
on the order. This path goes in S3, once no such session can still be paid.

**Status: applied 2026-10-30** (verified: 34 columns, `return_submissions_one_awaiting_per_order` present).

### Applying the settlement-ledger migrations (0007, 0008)

`drizzle/0007_settlement_operations.sql` adds the submission holder
(settlement vs cancellation), `settlement_operations` (one row per Shopify
effect, with its frozen request) and `replacement_lines` (how each exchange
order line was funded). `drizzle/0008_settlement_lease_generation.sql` adds
`settlement_operations.lease_gen`, the worker fence kept separate from the
refund idempotency attempt. Both additive and idempotent. **Apply both before
deploying** — settlement, cancellation and the recovery cron all read them.

```sh
psql "$DATABASE_URL" -f drizzle/0007_settlement_operations.sql
psql "$DATABASE_URL" -f drizzle/0008_settlement_lease_generation.sql
```

Verify: `return_submissions` 24 columns, `submission_lines` 16,
`settlement_operations` 21, `replacement_lines` 9.

**Status: both applied 2026-10-30** (verified as above).

## Deploy prerequisites for this branch

This branch requires a database migration and a one-time data seed before
it can go live. Do these **in this exact order**:

1. **Run the migration.** Apply exactly these two statements against the
   production database (`psql "$DATABASE_URL" -f ...`, or the Neon SQL
   editor). They are the complete schema delta for this branch:

   ```sql
   CREATE TABLE shipping_fees (
     country_code       text    PRIMARY KEY,
     return_fee_cents   integer NOT NULL,
     exchange_fee_cents integer NOT NULL,
     updated_at         timestamp NOT NULL DEFAULT now()
   );

   ALTER TABLE orders ADD COLUMN locale text;

   CREATE TABLE lookup_attempts (
     id           serial    PRIMARY KEY,
     ip           text      NOT NULL,
     attempted_at timestamp NOT NULL DEFAULT now()
   );

   CREATE INDEX lookup_attempts_ip_attempted_at_idx
     ON lookup_attempts (ip, attempted_at);

   ALTER TABLE orders ADD COLUMN exchange_reservation_id text;
   ```

   `exchange_reservation_id` holds the Shopify draft order that reserves the
   replacement garment between the customer paying for an exchange and an admin
   validating it. **Apply it BEFORE deploying** — Drizzle builds an explicit
   column list from `db/schema.ts`, so a deploy that runs ahead of the DDL
   breaks every order lookup in the portal, not just the exchange path. Nullable
   with no backfill: existing rows simply hold no reservation.

   `lookup_attempts` backs the lookup rate limit. Unlike `shipping_fees` it needs
   no seed — an empty table simply means nobody has failed a lookup yet, and the
   limit reads zero. It is safe to create before or after deploying.

   `locale` is intentionally nullable: every read site goes through
   `readLocale`, which falls back to `"es"`, so existing rows need no
   backfill.

   **Do not use `npx drizzle-kit push:pg` for this.** There is no `drizzle/`
   directory and no committed migration history, so `push` has nothing to
   diff against except whatever production happens to be right now. Any
   pre-existing drift between `db/schema.ts` and the live database surfaces
   as a proposed `DROP` — on a live `orders` table. If you run it anyway,
   read every statement it proposes before confirming, and abort if it
   proposes anything beyond the two above.

2. **Seed the fee table**, with `DATABASE_URL`,
   `NEXT_PUBLIC_SHIPPING_RETURN_COST`, and
   `NEXT_PUBLIC_SHIPPING_EXCHANGE_COST` all still set in the environment:

   ```bash
   npx tsx scripts/seed-shipping-fees.ts
   ```

   This writes the `*` and `ES` rows from the values the app is already
   charging, so the table starts at today's prices and no price moves as a
   side effect of this migration.

3. **Only then deploy** the new application code.

**Why the order matters:** between step 1 and step 2, `shipping_fees`
exists but is empty. In that window, `getFeeTable()` (`db/fees.ts`) returns
`{}`, and `feesForCountry` (`lib/fees.ts`) falls through to its zero
default because there is no `*` row yet. If the new code were live during
that gap, every return and exchange would be charged a shipping fee of
zero. Running the seed before deploying closes that gap entirely — the
table is never empty while the new code can read it.

**Status: this migration has been applied to production.** Steps 1–3 are
recorded here as history — the schema, the seed, and the deploy are all done.
`NEXT_PUBLIC_SHIPPING_RETURN_COST` and `NEXT_PUBLIC_SHIPPING_EXCHANGE_COST`
have since been removed from Vercel, so `scripts/seed-shipping-fees.ts` will
now refuse to run rather than seed anything. That is deliberate: fees live in
`shipping_fees` and are edited at `/dashboard/shipping-fees`. To re-seed a
fresh database, set those two variables in your shell for the one command.

## Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License.
