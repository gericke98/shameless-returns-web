# Change return method — scoping record (2026-12-03), from the inventory at ba0a053
Sources read: shameless-agent memory (Eleanor rebook, exchange-not-booked, sweeps 11-27..12-03), skill refs
returns.md / returns-portal.md / amphora-api.md, repo code. #313987 and #313438 appear in memory only as unsent drafts:
their descriptions come from the gateway's message, NOT confirmed.
Case map:
- #313322: NOT a method change (missing label; REQUESTED Shopify return; label sent 2 Dec). Existing primitives cover it.
- #313044, #313438: collection ↔ drop-off INSIDE the AMPHORA lane. Amphora decides it on a ticket; same price (fees do
  not depend on method); the label/QR is a ticket attachment the API cannot fetch. No lane in our code.
- #313987, #313268: SELF → AMPHORA collection. A real lane change. SELF waives the return leg, so the fee rises
  (Ricardo: €11, IT). Missing: changing return_method/shipment.method/pay_cents; approving a PENDING SELF Amphora
  return without carrier_data as an effect; stopping the SELF wait/reminder/day-10 alert; the new lane email (unique
  effect keys); collecting the difference (no second-payment path; refundPayment is full-only); pickup date (3 days'
  notice, human, ticket only).
Open for Santi: scope, fee-difference collection, pickup date.
