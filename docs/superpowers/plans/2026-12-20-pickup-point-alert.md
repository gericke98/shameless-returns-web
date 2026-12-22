# Pickup-point alert — plan rev 3: decision gate (20 Dec 2026, HEAVY)

Base main e92ef22, branch feat/pickup-point-alert. Brief A (Santi 20 Dec). Evidence in this folder: claims.md (live
reads), fixtures/ (17track answers, numbers replaced), codex_phaseA.md, codex_phaseB.md.
Status: plan reviewed twice by Codex (cap reached). NOT BUILT: the root fix needs Santi and Amphora (rule 1: "stop and ask").

Rules (verbatim): 1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until
phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix
(or stop and ask) — never ship the patch silently. 2. Before designing anything, read the official skills and docs for what
already exists, and reuse it instead of rebuilding. State in the design which official primitive you use, or why none fits.

## What we know (tested 20 Dec unless marked)
- Nothing we read today says reliably "waiting at a point" or "collected":
  - Amphora: #314503 FULFILLED while at a Ponto CTT; #313865 and #313779 still SHIPPED_PUDO after collection/delivery.
  - Shopify: #314503 has a false DELIVERED (4 Dec). CTT Express logs the handover to CTT Portugal as "Entregado" and
    Amphora forwards it, so Ana Rita's return window opened on a delivery that never happened.
  - 17track: files CTT PT's pickup-point event as Delivered_Other; GLS auto-detects as Swiss Post, and after changecarrier
    to GLS Spain (100189) + postcode still answers "No tracking information" (-18019909).
  - CTT's official state list does not contain "No ponto de entrega" or "Em devolução" (ctt.pt, Seguir objeto results).
- Deadlines exist only as carrier policy: CTT PT 5/10/15 business days by product (DS tier undocumented); GLS Point 7
  calendar days; Correos office 15 / Citypaq 5; DHL HU and UPS not read from an official page.
- Postmark has no idempotency key: at most once, with uncertain outcomes for a person, is the honest guarantee.
- 17track: 24 of the one-time 200 lookups left; paid API price unpublished. Volume ~1,600 parcels/30 days (BF peak).
- Shopify fulfillmentEventCreate: write_fulfillments; no notifyCustomer flag; may trigger Shopify's Delivered email.

## Codex verdicts (both rounds)
FOUNDATION: a separate outbound registry; Amphora "SHP <id>" ↔ Shopify order; parcel+purpose uniqueness; at-most-once
dispatch with uncertain outcomes; no Shopify writes from code; no agent/LLM primitive (langchain-build-agent).
PATCH (rejected): exact match on carrier sentences seen in fixtures; picking "the single fulfillment"; trusting 17track's
status for a carrier because one fixture looked right; deadlines from fixed day counts; age-based closure; order+number
as parcel identity; eligibility checked only before the claim; a rolling discovery window.

## Root fix (what has to exist before any customer email)
1. A coded final-mile feed per carrier, with pickup point, deadline and collected/returned states: from Amphora (the
   carrier contract holder) or the carriers' APIs; 17track only as a secondary source.
2. Producer-owned identities from Amphora: a fulfillment/parcel id per shipment and its Shopify fulfillment GID, plus
   the `fulfillment_to_shipped` webhook registered for our endpoint.
3. Amphora/CTT Express stop publishing the CTT PT handover as delivered; a parcel-level receipt record feeds the return
   window (lib/returnWindow.ts reads Shopify deliveredAt today).

## Decisions for Santi (A/B, recommended first)
- D1 Ask Amphora for 1–3 (A, recommended), or B buy a 17track plan and enable carriers one by one as each mapping is
  proven over many parcels (still no CTT PT pickup signal today).
- D2 Build now the observation-only foundation Codex approved (registry, observations, review cases to ops, fenced
  notification schema, NO customer email): A wait for D1's answer first, since identity and discovery depend on it
  (recommended); B build now and rework identity later.
- D3 Brief success criterion 1 (Ana Rita's email with office and deadline) cannot be met from any source we have; keep it
  as the acceptance test for the feed from D1.

## Immediate case facts for customer ops (not this repo's job)
- #313779: DHL Paket says delivered to the shipment address 3 Dec 09:01; Shopify has no deliveredAt.
- #314503: Shopify DELIVERED 4 Dec is false; the parcel is returning to Amphora since 15 Dec.
