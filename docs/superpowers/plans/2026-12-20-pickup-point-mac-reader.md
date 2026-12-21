# Daily pickup-point emails, carrier reads on Santi's Mac: rev 2 (HEAVY tier, emails customers), 20 Dec 2026

Santi, 20 Dec:
- Run the carrier reads every day at 09:00 Madrid, on his Mac.
- Email the customer when the parcel is at a pickup point: where it is and the last day to collect it.
- Send one reminder.
- Read only parcels not yet delivered.

Decisions:
- D-c = B: accept the GLS terms risk at about 2,000 reads a month.
- D-a = B: if the Mac missed the run, catch up when it wakes.
- D-b = A: first email plus a reminder 2 days before the deadline.

CTT Portugal is not read unattended, because of its Cloudflare bot check (Claude's limit).

Rev 1 got Codex verdict CHANGE BEFORE BUILD (`scratchpad/codex/macreader_phaseA.md:3680–3858`). Rev 2 answers each
blocker below. Foundations rules 1 and 2 apply (verbatim in rev 1 and in the Codex prompt).

## Step 0 evidence (done, observation only, 20 Dec)
Playwright with headless real Chrome on the Mac captured GLS's own response for 6 parcels:
`POST api.consignee.gls-spain.es/api/v5/expeditions/find`. PII-stripped fixtures are in
`2026-12-20-pickup-point-alert/fixtures/gls-v5-*.json`. Raw captures were deleted.

What the data has:
- `state.code`, plus a coded event list `tracking[].code` with `at`.
- `state.parcelShopExpirationDate`, a date such as `2026-12-26`.
- A `parcelShop` object: id, name, street, postcode, locality, `schedules[]`.

The event codes seen:

| Code | Meaning |
|---|---|
| `dataReceived` | label created |
| `picked` | GLS has the parcel |
| `onTransit` | in transit |
| `onDelivery` | out for delivery |
| `incidence` | failed attempt, with the reason in the description |
| `receivedOnParcel` | received at the shop |
| `deliveredOnParcel` | deposited at the shop |
| `delivered` | delivered |

When `delivered` follows `deliveredOnParcel`, the customer collected the parcel from the shop:
- #315066: deposited 09:40, `delivered` 13:24.
- #315073: absent, then redirected, deposited, then `delivered`.

That settles the case Codex called ambiguous (#315066). The data also holds the consignee's phone and email and the
collection QR. The reader never keeps or sends them.

What step 0 shows per carrier:
- **GLS passes.**
- **DHL fails.** Its page stops at the handover to the partner in the destination country.
- **UPS: no pickup parcel seen.**
- **DHL, UPS and CTT go to the ops digest only.** None of them can trigger a customer email.

## Design
1. **Parcel registry (server, `outbound_parcels`).**
   - One row per carrier parcel, keyed by the carrier's own id. For GLS that is `expeditionUuid`, with
     `expeditionCode` kept too.
   - Explicit bindings: Amphora order id, Shopify order GID (from the Amphora order's Shopify id), the Amphora
     `carrier_number`, and the carrier.
   - Several parcels on one order are several rows. A relabel is a new carrier id: a new row with its own notices.
   - Rows are enrolled by an outbound pass in the existing 15-minute `amphora-sync` cron. It pages `/orders` by
     `created_after` with a stored cursor, using the `amphoraListing` paging rules. A shipped order with a
     `carrier_url` becomes `discovered`.
   - The GLS `expeditionUuid` is bound on the first read.
   - A row stays open until a terminal state. Age never closes it. After 30 days open it becomes an ops case.
   - Amphora's `fulfillment_to_shipped` webhook (company-api.yaml:1910) is the root fix for discovery. Amphora has
     never registered its webhooks to us; asking them is in the drafted Amphora email. Until then, polling is the
     reconciliation path, not a shortcut.
2. **Observations (immutable).**
   - `parcel_observations`: id, parcel id, `observed_at`, newest carrier event `at`, an allow-listed copy of the
     payload, and a hash.
   - Parcel state is derived from the coded events, in carrier order. It is versioned: `state_version` goes up only
     when the newest carrier event changes. An older or stale observation never moves the state back.
   - States: `in_transit`, `failed_attempt`, `at_point` (needs a shop object plus an expiration date),
     `collected` (`delivered` after `deliveredOnParcel`), `delivered_home` (`delivered` with no deposit),
     `returning` and `returned` (codes not seen yet, so an unknown code makes an ops case), and `unknown`.
3. **The reader (Mac, launchd 09:00 local).**
   - Gets its work list from the server: `GET /api/pickup/work`, signed. It can only read the parcels the server
     lists.
   - For each one it opens the GLS page in Playwright (real Chrome) and captures the `expeditions/find` response.
     It keeps only allow-listed fields: state, tracking, parcelShop, expeditionUuid and expeditionCode.
   - It posts the observations bound to the server's parcel ids.
   - Signing: HMAC over method, path, body hash, timestamp and nonce; a 5-minute skew limit; a `reader_nonces` table
     to stop replays.
   - It has a dedicated `systemTarget("pickup-reader")` capability, which can only write observations.
   - The Mac's timezone doesn't matter: the server sets all dates in Europe/Madrid.
4. **Run coverage.**
   - The reader opens and closes a `reader_runs` row through the server.
   - A Vercel cron at 11:00 Madrid alerts ops if no run has completed since 09:00 the same day.
   - A launchd job missed while the Mac sleeps runs at wake (D-a = B). A Mac that's switched off stays visible
     through that alert.
5. **Notices (fenced ledger, reuses the `settlement_operations` lease pattern from `db/schema.ts:377–401` and 0008).**
   - `pickup_notices`: id, parcel id, kind (`first` / `reminder`), `evidence_version` (the parcel's `state_version`),
     state (`proposed` → `approved` → `claimed` → `sent` / `uncertain` / `voided`), lease_gen, owner, lease_until,
     `attempt_id`, Postmark MessageID and ErrorCode.
   - It is unique on (parcel_id, kind).
   - **Claim:** one transaction checks the parcel is still `at_point` at the same `state_version`, the deadline is
     still in the future, and the notice is `approved`. Only then does it move the notice to `claimed`, with a new
     `attempt_id`.
   - **Superseding evidence:** an observation that changes the state voids every pending notice in the same
     transaction.
   - **Crashes:** a crash after claiming but before the send started (no `dispatched_at`) can be claimed again once
     the lease expires. Once `dispatched_at` is set, a lost response becomes `uncertain`, goes to ops, and is never
     resent.
   - **Reminder:** created only after `first` is `sent`, and only on Madrid date = deadline − 2. If the first email
     is less than 2 days before the deadline, there is no reminder. If the deadline moves, the old reminder is voided
     and a new one is proposed against the new version.
6. **Recipient.**
   - Read at claim time from Shopify, by the bound order GID, through `shopifyGraphQL`: the email and the customer
     locale (es, else en).
   - With no email, there is no notice and the parcel becomes an ops case.
7. **Email.**
   - A pure builder in `lib/emails.ts` (es/en), in HTML and plain text.
   - It shows the shop name, address and hours, and the last day, all from the coded fields.
   - The instruction is only what GLS's page itself shows: "show the QR code in the GLS tracking page or app at the
     Parcel Shop", plus the GLS tracking link from Amphora's `carrier_url`. No claim about bringing ID.
8. **Approval.**
   - `PICKUP_EMAILS_ENABLED` must be exactly `"true"`, otherwise everything stays `proposed`.
   - Santi approves the listed notice ids (a script writes `approved`, with who and when). A changed
     `evidence_version` voids an approval.
   - Dry runs never use up a notice: `proposed` is not a send.
9. **Ops digest.**
   - Sent through the `ops_alerts` outbox once a run completes, keyed `pickup:<run id>`.
   - It holds:
     - notices proposed, sent and uncertain;
     - failed attempts;
     - DHL/UPS/CTT parcels still open, with their links;
     - unknown codes;
     - parcels open more than 30 days;
     - read failures.

## Proof
Unit tests:
- the state machine over all 6 fixtures and unknown codes;
- notice uniqueness;
- collection between claim and send;
- crash before the send;
- an uncertain Postmark result;
- a voided approval;
- replay and skew rejection;
- stale observations;
- two parcels on one order.

Real proof:
- PG16 for the migration and the races.
- A Neon branch with the reader live on the Mac, in dry mode, against the 20 Dec GLS parcels.
- Screenshots of the email at desktop and 390px.
- One Codex code review.
- Santi approves the first batch.

## After Codex round 2 (cap reached, 20 Dec): `scratchpad/codex/macreader_round2.md:3617–3836`, verdict CHANGE BEFORE BUILD
Accepted, and these become rev 3 with no further review round:

1. **Current state vs history.**
   - The waiting decision reads the carrier's *current state* (`state.code = receivedOnParcel` together with
     `parcelShopExpirationDate` and a `parcelShop`), not the order of events.
   - `incidence` is never read as "failed attempt".
   - A `delivered` state is stored as `carrier_reported_delivered`. It suppresses pickup emails and claims nothing
     about who received the parcel.
2. **Deadline.**
   - GLS's date is shown exactly as given ("GLS keeps it until 26 December"), with the shop hours exactly as given.
   - No Saturday promise and no computed date.
3. **Discovery.**
   - Every Amphora order is stored when first seen, through the `created_after` cursor.
   - Orders not yet shipped are re-read by id until they ship, so an old order shipped today is still found.
4. **Versioning.**
   - `evidence_version` changes on any change to anything the email depends on: state, shop, deadline, recipient or
     binding.
5. **Notice ledger.**
   - Three separate records: entitlement (unique per parcel and purpose), proposals (versioned, superseded in place),
     and attempts.
   - Dispatch goes through the serialized authorization in `lib/settlement/ledger.ts:811–857`: an explicit
     `dispatched` transition that rechecks eligibility, the approved evidence, recipient, deadline, owner, generation
     and lease. Results are fenced.
   - Postmark outcomes are recorded as accepted, rejected or uncertain.
   - No reminder on the same Madrid date as the first email.
6. **Reader authorization.**
   - Its own capability, bound to reader id, run and assigned items. It is not `systemTarget`, and the boundary tests
     are updated.
   - Fields are allow-listed down to nested level. A fresh browser context per run. If a challenge page appears, the
     reader stops.
7. **Run coverage.**
   - The server creates the Madrid-dated run and its assigned items.
   - Coverage is computed from each item's outcome. The 11:00 check alerts on a missing or partial run.
   - The Mac claims any work that's due whenever it's awake.
8. **Manual reviews.** A `parcel_reviews` table for CTT, DHL and UPS: reviewer, disposition, evidence.

Open, for Santi (A/B): **physical parcel identity.** Amphora `/orders` gives one carrier number per order. Codex says
a relabel or a second parcel could earn a second first email.
- A: one pickup entitlement per Amphora order. An order whose carrier reference changes, or that has more than one
  expedition, goes to manual review with no email. Buildable now (recommended).
- B: no customer emails until Amphora supplies parcel ids and fulfillment webhooks.

**Decided by Santi, 20 Dec: A.** One pickup entitlement per Amphora order. Orders whose carrier reference changes, or
that have more than one expedition, go to manual review with no email.

## Real proof, live data (21 Dec): three corrections
The first live discovery (Neon branch `pickup-proof`, schema only, policy `open_from` 5 Dec) refused the whole
Amphora listing. Reading the 1,083 orders created since 28 Nov (ids, statuses and field names only) showed why (1,066 SHP, 17 not):

1. **Not every Amphora order is a Shopify order.** 17 of 1,083 are `API 8D0F0EC5-#<n>-REP` (10) / `-EX` (1) (our own
   replacement orders), `CHN <n>` (1, an Amphora exchange) and `API ...-TEST-*` reservations (5). They carry the same fields
   as SHP orders, but no Shopify reference. Identity stays the Amphora id, whatever its kind (rule 4); only an
   `SHP <n>` id names a Shopify order, so `shopify_order_id` is NULL for the rest. Such a parcel is read like any
   other; waiting at a point, it opens review `no_recipient_source` and is never emailed.
2. **A tracking link is not "shipped".** 46 `PROCESSING` and 12 `PROCESSING_WAIT` orders already had a carrier link.
   The build had recorded those as `closed` (link present, no shipping time), so they would never have been read.
   Shipped now means Amphora's `time_shipping`. `discoveredStage`: CANCELLED → closed; no `time_shipping` →
   unshipped; shipped before `open_from` → closed; shipped from `open_from` with a link → open, without one → review
   `no_tracking_link`.
3. **Cancelled orders never ship**, so they were re-read by id forever. CANCELLED now closes the order.

The observation route had the same `SHP`-only id rule; it now takes any id, bounded by the assigned-item check.

Open for Santi (A/B), not blocking: replacement parcels (`-REP`/`-EX`) waiting at a point.
- A: a person tells the customer (built now: review `no_recipient_source`).
- B: resolve the recipient from our own replacement-order record, then email like any order (a later change).

## Codex code review (21 Dec): `scratchpad/codex/code_phaseA.md` — CHANGE BEFORE SHIP, 7 blockers, 11 majors
Implementation mistakes against this spec, all fixed in the next commit (no redesign):

| # | Finding | Fix |
|---|---|---|
| B1 | An approved notice could go out on yesterday's evidence | Proposal, claim and dispatch need an observation of that parcel in today's Madrid run (`parcel_state.observed_on`) |
| B2 | `--auto-approve` was never in the spec (§8: Santi approves listed ids) | Removed: column, script flag and code path |
| B3 | A GLS response was not bound to the assigned parcel | The reader keeps only the `expeditions/find` POST whose `reference` and `postalCode` equal the assigned link's; it sends the reference; the server refuses one that is not the order's Amphora carrier number |
| B4 | The reader grant was ignored; a failure could race an observation | Both writes lock the run item first (`FOR UPDATE`), check the run's reader, and consume the item once |
| B5 | A new tracking link, recipient or locale kept the approval | The proposal stores its carrier link and locale; dispatch needs both to match; a binding change supersedes |
| B6 | A resolved review could be "reopened"; a reference change kept approvals | One statement resolves and moves the order; a reference change supersedes every undispatched proposal |
| B7 | `deliveredOnParcel` counted as waiting | Only the current state `receivedOnParcel` is waiting; anything else is `unknown` (review) |
| M1/M2 | Open orders were never re-read; by-id reads did not check what came back | Open and unshipped orders are re-read by id each run; a missing id is an alert; carrier link changes apply to open orders |
| M3 | A stale observation could replace newer evidence | The newest event time only moves forward; an observation older than it, or with no events once one is known, is stored but not applied |
| M4 | Proposal insertion raced evidence writes | Insertion locks the order first |
| M5 | Lease checked against transaction start | `clock_timestamp()` |
| M6 | Attempts were overwritten | `pickup_attempts`, one row per claim; claim checks the full eligibility too |
| M7 | The reader carried on after a challenge and opened any URL | Only `https://mygls.gls-spain.es/e/<n>/<postcode>` is opened; a challenge or block stops the run |
| M8 | Event descriptions and free failure text were kept | Events keep code and time only; failures are a fixed set of codes |
| M9 | Missing Shopify email, DHL/UPS and incidence were invisible | Missing email → review `no_recipient`; the digest lists open DHL/UPS/CTT parcels with links and incidence readings (§9) |
| M10 | Coverage marker written before the alert | The outbox dedupe key is the only marker |
| M11 | `0040` broke the migration-history test | Renamed `0016c_outbound_pickup.sql`, main's convention (0016a, 0016b) |
| m1 | Impossible dates passed | Real calendar check |
| m2 | No run at wake/login; "yesterday" by 24 h | `RunAtLoad`; previous Madrid calendar day |

Not changed, for Santi (A/B): standing approval for daily sends (B2 removed it); a review per DHL/UPS parcel
(spec §8, about 1,000 a month) vs the digest list (§9, built).

## Santi's decision (21 Dec 2026): send automatically, no per-email approval

Santi, in chat on 21 Dec: "Send automatically: every day the system builds each email from the fixed template and sends
it by itself. No approval by anyone. You get the daily digest of what went out." This supersedes §8's approval by id
and the "Codex code review B2" removal of `auto_approve` (that flag was unrecorded and not decided; this is decided and
recorded). The email text (es/en, first and reminder, `lib/emails.ts` `PICKUP_COPY`) was shown to him on 21 Dec for
approval; emails stay off (`PICKUP_EMAILS_ENABLED` unset) until he approves it.

Built:
- `pickup_standing_approvals` (id, granted_by/at, revoked_by/at; at most one in force). A new version is created
  `approved` with `standing_approval_id` naming the grant in force, otherwise `proposed`. A person's approval
  (`approved_by`) and a standing one are separate and never both (CHECK). Revocation is prospective and kept;
  `PICKUP_EMAILS_ENABLED` stays the kill switch for versions already approved.
- `pickup-admin standing --by <who> [--revoke] --write`.

### Codex code review of the standing approval (21 Dec): CHANGE BEFORE SHIP → fixed

Review: scratchpad `codex/code_standing.md` (prompt `code_standing_prompt.md`); Codex reproduced B1 on PGlite.

| # | Finding | Fix |
|---|---|---|
| B1 | A changed tracking link could be emailed on a reading taken from the OLD link (the version is superseded, but the reading stayed eligible; with no human in between, the replacement was sent). | Eligibility (`eligible()`: proposal, insert, claim, dispatch) requires the applied observation's run item — the exact link it was read from — to equal the order's current link. Regression test proves fail-without/pass-with. |
| M1 | Standing approval history lost on revoke; `standing:<who>` free text indistinguishable from a person. | Grants are rows with stable ids, kept on revoke; proposals reference the grant by id. |
| M2 | The 11:00 digest could miss sends made later in the day (dispatch runs to 20:59). | Evening send digest at ≥ 21:00 Madrid from the attempt ledger, dedupe `pickup-sent:<date>`, independent of reader coverage. The 11:00 digest keeps coverage, reviews and manual carriers. |
| m1 | Revocation test did not test a post-revocation version. | Tests: grant→revoke→new version proposed; approved-before-revoke stays claimable; CHECKs refuse half states; fences under standing approval (stale read, expired lease, changed recipient). |
