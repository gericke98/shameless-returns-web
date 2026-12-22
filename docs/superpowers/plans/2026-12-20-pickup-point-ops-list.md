# Daily pickup-point list for ops (LIGHT tier, 20 Dec 2026)

Replaces nothing in plan rev 3 (`2026-12-20-pickup-point-alert.md`). It is the stop-gap Santi chose on 20 Dec while D1
(a coded feed from Amphora or CTT) is asked for. No customer email, no Shopify write, no carrier page read by software.

## What it does
Once a day (08:00 Madrid), a server job reads Amphora's outbound orders, picks the parcels that may be waiting for the
customer, and sends ops ONE email: one row per parcel with the order number, customer first name, country, carrier,
days since shipping, the carrier tracking link (Amphora `carrier_url`) and a ready reminder text (es/en, by order
locale) that ops can paste into email or WhatsApp after opening the link. A person opens every link.

## Which parcels (open decision S1 below)
- Every order with Amphora `internal_status = SHIPPED_PUDO` (13 today: DHP 7, GLS 5, UPS 1).
- CTT Portugal is invisible to that status: Amphora marks it FULFILLED when CTT Express hands over (#314503). The only
  honest selector is "carrier CTT PT and shipped in the last N days", which lists every CTT PT parcel, home or point
  (~206 per 45 days, so ~5 new a day and ~70 open over a 15-day hold).
- A parcel leaves the list when ops marks it done (collected / returned / customer told), or when Amphora leaves
  SHIPPED_PUDO. A stale SHIPPED_PUDO (#313865, #313779) stays until ops marks it: Amphora does not clear it.

## Mechanisms (FOUNDATION vs PATCH)
- Identity: the Amphora order id (`SHP <shopify legacy id>`), already the key everywhere. FOUNDATION.
- Selection: Amphora's own status field, not text. FOUNDATION for SHIPPED_PUDO; the CTT PT window is a selector by
  carrier + age and is labelled in the email as "may be at a point, check", not as a fact.
- "Done" is an explicit row ops writes (`pickup_checks`: order id, outcome, who, when), additive migration. FOUNDATION.
- Delivery: the existing `ops_alerts` outbox with dedupeKey `pickup-list:<Madrid date>`, so a re-run sends nothing new.
- Schedule: new path in `vercel.json` crons next to `tracking-sync`, guarded by `verifyCronRequest`.

## Tests / proof
Unit: selector over the 45-day fixture (13 PUDO + CTT PT window), dedupe on re-run, "done" removes the row.
Real: run on a Neon branch against live Amphora (read only), screenshot the ops email; one Codex code review.

## Decisions for Santi
- **S1 CTT Portugal**: A = include every CTT PT parcel shipped in the last 15 days (~70 rows, ops checks each once)
  (recommended until Amphora/CTT answers); B = leave CTT PT out until the feed exists (misses Ana Rita-type cases).
- **S2 who gets it**: the current ops alert address, or another inbox.
