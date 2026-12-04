**NOT SHIP — 4 P1 findings and 4 P2 findings.**

Reviewed `feat/change-method` at `283822e`, including all 28 commit bodies, test/revert-proof claims, divergences, and spec precedence through W-10. No supplied input was inaccessible. Repository `AGENTS.md` and `.claude/skills/` are absent.

All findings below were reproduced using in-memory PGlite, real migrations and production modules, with fake providers. TypeScript passed. No files, network services, or production systems were changed. The full Vitest/PG16 suite and destructive revert proofs were not rerun.

1. **P1 — PATCH: cancellation can succeed without creating its refund obligations.**  
   Evidence: [cancelReturn.ts:149](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/handlers/customer/cancelReturn.ts:149), [ops.ts:1019](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/ops.ts:1019).

   **Reproduction:** paused the real customer handler after successful fake Amphora cancellation, before the obligation transaction. `payment_refunds` remained empty; refund recovery sent nothing; another customer claim returned `cancelled`. Injecting the equivalent termination into registration cancellation left a `confirmed` command, zero refund rows, and zero recovery sends.

   **Change:** give both paths a durable cancellation command containing the frozen payment set before dispatch. Record confirmed cancellation and activate its refund obligations atomically; recover unfinished commands, including ambiguous provider outcomes. Refunds must remain conditional on cancellation succeeding. The one-hour alert/manual rerun in **B1 divergence 5 is a PATCH**, not recovery of the obligation.

2. **P1 — PATCH: finding a failed Stripe refund closes the debt as refunded.**  
   Evidence: [refundPayment.ts:91](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/refundPayment.ts:91), also line 100.

   **Reproduction:** fake Stripe raised a real `StripeIdempotencyError`; its refund listing returned the matching `payment_refund_key` with `status: "failed"`. The real sender and ledger recorded `state: "confirmed"`, `external_id: "re_failed"`, and returned `refunded: true`.

   **Change:** run newly created and recovered refund objects through one outcome classifier. A matching identity establishes ownership; its status must still establish success. Failed/canceled refunds must retain the debt and produce the rejected-refund alert.

3. **P1 — PATCH: F4-3 still sends a booking claim from carrier assignment alone.**  
   Evidence: [refresh.ts:388](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/refresh.ts:388), [parcelNotify.ts:118](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/parcelNotify.ts:118).

   **Reproduction:** refreshed an unconfirmed change with Amphora `APROVED`, carrier UPS, and a tracking number. Refresh inserted `milestone:collection`; the real executor sent **“Your collection is scheduled.”** The change remained `ticket_sent`, with `confirmed_date = NULL`.

   **Change:** separate carrier assignment from confirmed collection in the shared parcel model. Every producer of a collection-booked/scheduled claim must consume the same explicit booking-confirmation fact. The new `collection-booked` effect cannot be the only guarded path. **R1 #5 / R2 #3 remain OPEN.**

4. **P1 — PATCH: a superseded parcel’s ticket can confirm and email the current return as booked.**  
   Evidence: [confirm.ts:156](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/confirm.ts:156), [notify.ts:275](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/providers/notify.ts:275).

   **Reproduction:** ran the real approve and pickup effects, which released the holder. Ran real `reissue`, then confirmed the old ticket. Confirmation succeeded, the booked email sent, and the change became `done` although `mc.registration_id != sh.registration_id`.

   **Change:** make booking validity explicitly belong to the frozen physical target. Reissue/cancellation must invalidate the active booking relationship and supersede obsolete unsent notices. Confirmation and notification claims must recheck that relationship under the shared locks; `/success` must read the current valid booking. Frozen identifiers alone do not enforce their continuing ownership. **R1 #8 remains incomplete.**

5. **P2 — PATCH: message `date + side` is not a guaranteed message identity.**  
   Evidence: [confirm.ts:83](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/confirm.ts:83).

   **Reproduction:** supplied two Amphora messages with the same timestamp and side: one refused collection, one confirmed it. Reversing their array order changed the stored evidence. Both calls were eligible to confirm; `.find()` silently selected the first message.

   The supplied Amphora contract guarantees no uniqueness for message timestamps. The absence of a message ID does not make this composite unique.

   **Change:** obtain a stable provider message identity, or explicitly model an immutable, locally identified observation plus the operator’s collection/date attestation. Confirmation must name that stable record. This requires changing the evidence contract; a timestamp/content/position tie-breaker would preserve the weakness. **The B2 message-identity divergence is not acceptable as implemented.**

6. **P2 — PATCH: obsolete tracking-rejection instructions survive the lane change.**  
   Evidence: [commit.ts:50](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/commit.ts:50), supersession at line 82.

   **Reproduction:** submitted and rejected tracking through the real tracking functions, leaving its notification unsent. The method change committed. Running the old notification then sent **“We need the correct tracking number for your return”** while the shipment was already AMPHORA.

   **Change:** define SELF-only notice applicability from explicit notice purpose, attempt ownership, and lane. Use that same definition for in-flight exclusion, atomic supersession, and claim guards. Cover tracking-rejection instructions alongside instructions/reminders. **R1 #9 is only partially closed.**

7. **P2 — PATCH: an unattached pay-link command can become permanently unrecoverable.**  
   Evidence: [payment.ts:83](/Users/santiagogickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/payment.ts:83), recovery at [payment.ts:278](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/payment.ts:278).

   **Reproduction:** left an accepted command without a session after an outage, then aged its creation time by 26 hours. A fake enforcing Stripe’s documented minimum Checkout lifetime rejected the fixed `created_at + 24h` expiry on every reconciliation. The command stayed `awaiting_payment`; a new command refused `change-in-progress`.

   **Change:** persist the complete Checkout-creation intent and classified creation outcome. Definitive non-sends need a durable terminal disposition; uncertain creation needs recovery by explicit command/session correlation or operator resolution. Repeatedly calling create with an unusable deadline cannot recover it. **R1 #3’s pay-link lifecycle is incomplete.**

8. **P2 — PATCH: gateway answers can contain customer data through the echoed reason.**  
   Evidence: [gatewayAnswers.ts:31](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/gatewayAnswers.ts:31), [command route:24](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/app/api/returns/commands/[commandId]/route.ts:24).

   **Reproduction:** stored a valid reason containing a fake customer’s name, address, and email. The real authenticated GET command returned all three verbatim in `request.reason`.

   **Change:** reconcile the “echo immutable request” and “no customer data in any answer” requirements at the contract level. Separate private free-text context from a public request composed of closed, safe fields. Regex redaction would be a PATCH. The current privacy tests omit customer data supplied inside otherwise valid request fields.

| Mechanism | Judgment | Prior-review closure / evidence |
|---|---|---|
| Agreement rewrite and settlement fence | **FOUNDATION** | R1 #1 **CLOSED**: atomic sequence advance, [agreementVersion.ts:54](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/settlement/agreementVersion.ts:54). |
| Authoritative payment ownership | **FOUNDATION** | R1 #2 / R2 #1 **CLOSED**: ordinary acceptance and cutover write the relation, [submissionScope.ts:384](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/submissionScope.ts:384), [cutover.ts:382](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/parcels/cutover.ts:382). |
| Cash comparison and W-10 waiver | **FOUNDATION** | R1 #4 **CLOSED**: [terms.ts:59](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/terms.ts:59); 30-cent waiver reproduced correctly. |
| Accepted-state and tracking eligibility | **FOUNDATION** | R1 #6 **CLOSED**: [eligibility.ts:50](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/eligibility.ts:50). Tracking submission after commit refused correctly. |
| First payment application wins | **FOUNDATION** | R2 #6 **CLOSED**: locked application, [payment.ts:185](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/payment.ts:185). Duplicate control produced one top-up and no refund. |
| Payment-owned refund execution | **FOUNDATION** | R2 #2’s executable-owner issue **CLOSED**: paid-after-cancellation control bound and refunded the top-up once. |
| Refund claim, fence, blocked, unknown, resolution | **FOUNDATION** | Explicit payment ownership and guarded state transitions, [refundLedger.ts:248](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/payments/refundLedger.ts:248). |
| Cancellation-to-refund handoff | **PATCH** | Finding 1; B1 divergence 5 rejected. |
| Recovered refund interpretation | **PATCH** | Finding 2. |
| Durable wake and SELF wait termination | **FOUNDATION** | R1 #7 / R2 #4 **CLOSED**: [run.ts:154](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/run.ts:154), [returnLifecycle.ts:111](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/workflows/returnLifecycle.ts:111). |
| Separate Amphora return/order targets | **FOUNDATION** | R2 #5’s identifier-domain issue **CLOSED**: pickup uses the frozen order; approve uses the frozen return. |
| Exclusion during physical sends | **FOUNDATION** | R2 #7 **CLOSED** within the specified send interval: holder ownership and terminal release, [outcomes.ts:50](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/outcomes.ts:50). |
| Booking truth across F4 notification paths | **PATCH** | R1 #5 / R2 #3 **OPEN**; finding 3. |
| Booking validity after target replacement | **PATCH** | R1 #8 **incomplete**; finding 4. |
| Ticket-message identity | **PATCH** | Finding 5. |
| Obsolete SELF notices | **PATCH** | R1 #9 **partially closed**; finding 6. Persisted refusals are implemented. |
| Missing-session recovery | **PATCH** | R1 #3 **incomplete**; finding 7. |
| Gateway authentication and command idempotency | **FOUNDATION** | Shared constant-time comparison, entry-point credentials, persisted decisions/conflicts; [gateway.ts:59](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/gateway.ts:59), [request.ts:373](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/methodChange/request.ts:373). |
| Gateway privacy boundary | **PATCH** | Finding 8. |

The appropriate existing primitives are Workflow’s `createHook`/`resumeHook`, PostgreSQL transactions/CAS, and the F4 claim/fence/unknown/outcome engine. No agent-framework primitive fits this deterministic operation. The remaining PATCH mechanisms prevent **SHIP**.