# Amphora returns: say what Amphora actually booked (plan, HEAVY tier: email sending)

Status: DRAFT 2026-12-06, waiting for Santi's A/B decision and for Codex plan review (Codex is available from 9 Dec). Code base: feat/change-method @ 4b59004 and main @ 2e2e9be.

## Foundation rules (verbatim)
1. Fix the root cause. Never a heuristic, tie-breaker, special case, flag, retry, regex over words, "until phase N" stopgap, or workaround for an existing weakness. If the root fix is bigger than the ask, say so and do the root fix (or stop and ask). Never ship the patch silently.
2. Before designing anything, read the official skills and docs for what already exists, and reuse it instead of rebuilding.

The reviewer judges FOUNDATION vs PATCH for each mechanism. Official primitive: none applies (no agent or LLM). This is the Amphora Company API plus our email module.

## Facts (sources opened 2026-12-06)
- **The portal sells something Amphora doesn't deliver.** For Amphora returns the portal offers "Recogida a domicilio", and the email says "Nuestro mensajero recogerá… no necesitas imprimir nada" (lib/emails.ts:169–204). The approved change-method texts 1b, 1c and collectionBookedFor promise the same, and change-method charges a fee for a collection.
- **Amphora books DHL Parcel (DHP) returns as PUDO drop-offs.** Its own words on the ticket for #313044 (zendesk 1070558): "creada para ser recogido de un PUDO". Amphora emails the customer the label itself ("Información sobre tu devolución"). Seen for Vittoria #313044 and Julia #313772; not documented by Amphora.
- **UPS returns look like real collections**, but that is not confirmed.
- **Amphora's records don't say which service was booked.** Live GET /returns records for DHP (#313044, #313772, #313196) and UPS (#314450, #314345) have the same fields; only `carrier` differs. company-api.yaml has no pickup/drop-off field.
- **We can't fetch the label.** GET /returns/{id}/shipping_label returns 403 "Missing Authentication Token" with our key.
- **Scale:** 68 DHP returns, of which 40 were received. The confusion is documented in 3 cases (#313044, #313772, #313196).

## Root cause
We promise a service (home collection) that Amphora doesn't book for DHP, and we have no explicit data telling us which service was booked. Copy alone can't fix this, and choosing the text from the carrier name is forbidden (foundation rule 4: identity and state come from explicit data, never names).

## Decision for Santi (A/B)
- **A. Amphora books a real home collection for every return (recommended if collection is the product).**
  - Ask Amphora to switch DHP returns to pickup, or to use UPS for those countries.
  - The service becomes true by contract, and our copy stays as it is.
  - Code change: none for the copy. Every new return records its service as `collection`, stating which contract fact this rests on.
  - Change-method stays valid.
- **B. Drop-off is the product for DHP.**
  - We need explicit per-return data. Amphora would have to put the service in the API, or confirm in writing the rule "carrier code X → service Y". We would store that as data with its source and date: an `amphora_services` table keyed by Amphora's carrier code (an identifier Amphora returns, not text we interpret), with `service`, `source_ticket` and `confirmed_at`.
  - The portal and emails then choose the copy from the stored service: collection, or drop-off with "the warehouse emails you the label".
  - A carrier with no confirmed row fails closed: no promise is made, and the copy says the warehouse will email the instructions.
  - Change-method may only sell collection on carriers whose confirmed service is collection.

Either way the first step is the same: a written question to Amphora (which you haven't approved yet). For A it asks them to book pickup; for B it asks them to confirm the service per carrier. Neither path can be built without their answer.

## Build (after the decision and Amphora's answer; one job)
1. Additive migration: the `amphora_services` table (B), or a recorded contract row (A).
2. Every Amphora return email (live, plus change-method 1a/1b/1c and the success.* lines) reads the service. The template is chosen by service, and a missing row fails closed as above. Text changes go back to Santi for approval.
3. Tests:
   - each service × locale renders the right promise;
   - an unknown carrier fails closed;
   - change-method refuses a carrier that isn't a collection carrier.
4. Neon-branch preview: one real DHP return and one UPS return, emails checked in the Postmark sandbox.
5. One Codex code review against this plan.

## Cutover gate
Change-method and the 1c "collection confirmed" email stay off for any carrier whose service isn't confirmed as collection.
