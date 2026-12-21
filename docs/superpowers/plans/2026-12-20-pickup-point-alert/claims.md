# Claims gate — pickup-point alert (20 Dec 2026)

Live sources saved in /private/tmp/claude-501/s/125242507538/scratchpad/live/ (read-only reads, 20 Dec).

| # | Claim (from brief / records) | Live source opened | Verdict |
|---|---|---|---|
| 1 | #314503 Ana Rita (PT, CTT) left at a CTT office 4 Dec, never collected, returning | 17track gettrackinfo DS265609414PT (CTT PT 16101): 4 Dec 12:07 "No ponto de entrega … disponível para levantamento" at "Ponto CTT Santiago Riba Ul 3720"; 15 Dec "Não entregue"; 15 Dec 18:43 "Em devolução" | verified |
| 2 | Amphora has her email + phone | amphora_orders_4cases.json: customer_email/customer_phone present | verified |
| 3 | Amphora `internal_status` SHIPPED_PUDO marks parcels at a pickup point | company-api.yaml Order.internal_status; live #313865 and #313779 = SHIPPED_PUDO | verified as a field; CONTRADICTED as a reliable signal: #314503 is FULFILLED (time_fulfilled 4 Dec 12:30) although it sat at a Ponto CTT; #313865 still SHIPPED_PUDO though collected 11 Dec; #313779 still SHIPPED_PUDO though DHL says delivered 3 Dec |
| 4 | Shopify recorded #314503 as delivered | Shopify fulfillment 8624521740614: DELIVERED, deliveredAt 2026-12-04T12:30:02Z (from Amphora) | verified — and it is FALSE: CTT Express "Entregado" 4 Dec 12:43 = handover to CTT Portugal. Her return window opened on a delivery that never happened |
| 5 | #314421 Inés (ES, GLS locker) returned from the locker | Amphora FULFILLED, refused_order true, time_fulfilled 17 Dec; Shopify ATTEMPTED_DELIVERY 17 Dec, deliveredAt null | verified (returned); GLS events not readable via 17track (see 9) |
| 6 | #313779 (HU, DHL point BUDAPEST 70) unclear | 17track DHL Paket 7041: 1–2 Dec "recipient not present" ×3; 3 Dec 09:01 "delivered to the shipment address"; Amphora still SHIPPED_PUDO; Shopify IN_TRANSIT, deliveredAt null | contradicted "unclear": DHL says delivered 3 Dec. "BUDAPEST 70" not seen in any event (unreadable from what we have) |
| 7 | #313865 Luna collected 11 Dec, Shopify never recorded delivery, blocked her return | Shopify fulfillment 8593950540102: DELIVERED event happenedAt 11 Dec created 19 Dec 23:39 by hand ("per customer; Santi 19 Dec"); GLS events in Shopify show "Deposited in PS GLS DIS CARREFOUR EXPRESS" 1 Dec | verified; already repaired by hand 19 Dec |
| 8 | 17track quota is a ONE-TIME 200 | 17track getquota 20 Dec: quota_total 200, used 176, remain 24; docs (plus.17track.net/docs quickstart): "New accounts … receive a one-time allocation of 200" | verified; memory note said 89 left on 3 Dec → stale |
| 9 | 17track can read GLS Spain if given carrier 100189 + destination_postal_code | memory note (3 Dec finding). Live: both GLS numbers are registered under Swiss Post 19251 (auto-detect) → NotFound | documented, not re-tested today (changecarrier costs 1 quota) |
| 10 | 17track classifies "waiting at a point" | 17track docs: AvailableForPickup / DeliveryFailure_* / Exception_Returning. Live: CTT PT pickup-point event got sub_status Delivered_Other, milestone AvailableForPickup null | CONTRADICTED for CTT PT: 17track's own status is wrong for the trigger case |
| 11 | tools/track.py reads CTT, GLS, DHL events | track.py: 17track v2.2 wrapper; says GLS Spain NOT supported | partially contradicted (GLS note is stale per #9) |
| 12 | returns-web sends customer email itself | lib/emails.ts + app/api/cron/tracking-sync/route.ts: Postmark, From hello@shamelesscollective.com | verified |
| 13 | Return window counts from Fulfillment.deliveredAt | lib/returnWindow.ts @ e92ef22 | verified |
| 14 | Volume | Amphora /orders since 5 Nov: 2434 orders; shipped carriers GLS-ES 1233, DHP 773, CTT 206(PT)+15(ES), UPS 127, Correos 7; 13 SHIPPED_PUDO now | verified (BF peak) |
| 15 | Shopify `fulfillmentEventCreate DELIVERED` has been used by hand | scratchpad oe/fe.graphql (Jorge #314057), Luna 19 Dec event | verified as done by hand; scope of returns-web's token UNREADABLE here (token only in Vercel) |
| 16 | 17track paid API price | docs read: "Each plan is valid for 12 months", "Custom … Contact Us"; no prices | unreadable (not published on pages read) |
