**Not ship.** HEAD and `main` both resolve to `76ee0a2`. I read the full plan and every existing file it names, plus the relevant callers/readers. The five proposed defect files and migration `0017` do not exist yet. `.claude/skills/` is absent.

I checked the Shopify and email skills and official docs. Shopify return mutations and the existing SQL ledger/outbox fit; agent primitives do not apply. **These corrections remain unrecorded in the plan because the workspace is read-only.**

Here, **P** means `docs/superpowers/plans/2026-11-27-defect-replacement-plan.md`.

| Mechanism | Judgment |
|---|---|
| Approval table | **FOUNDATION**: explicit authority and stable IDs (P:39). |
| Lookup entry | **FOUNDATION** credential reuse; **PATCH** if it inherits content-derived confirmation (P:57). |
| One-statement submission | **FOUNDATION** approach; atomicity contract incomplete (P:71). |
| Provenance `defect` | **FOUNDATION** explicit source (P:73); insufficient as lifecycle policy. |
| `submission_labels` | **FOUNDATION** ownership; **PATCH** integration while readers remain order-scoped (P:87). |
| Destination constants | **FOUNDATION** explicit destinations (P:83). |
| Admission at submit | **FOUNDATION** reuse of approval authority and FX gate (P:96). |
| Goods operation skipped | **PATCH**: removes the completion obligation (P:98). |
| Cron exclusion | **PATCH** as written: exclusion without durable alternative admission (P:102). |
| Email | **PATCH**: unsupported recovery and delivery claims (P:107). |

No P0 established. Required plan corrections:

1. **P1 — Accepted insert violates an existing CHECK.** P:73 omits `accepted_at`; `drizzle/0014_settlement_holds.sql:93` requires it for every accepted submission. `return_method` is also mandatory (`0006_return_submissions.sql:21`). **Fix:** specify the complete accepted-row contract, including `accepted_at = now()`, method, and every zero-valued agreement field.

2. **P1 — Approval identity and quantity do not match storage.** P:39 stores line-item GIDs, but `db/repository.ts:71` stores bare REST IDs; its quantity is the entire purchased line (`:78`). P:65’s exact match fails, and one defective unit from a quantity-two line cannot pass its whole-row quantity check. **Fix:** canonicalize IDs explicitly and model approved/submitted quantity allocations independently of whole-row confirmation. Freeze fulfillment IDs using the existing resolver (`lib/submissionProposal.ts:75`); confirmation requires them (`lib/submissionConfirmation.ts:150`).

3. **P1 — “Save exactly as lookup” imports content-derived state.** `lib/server/handlers/lookup.ts:196` derives prior confirmation from note descriptions; `utils/order-utils.ts:91` matches garment titles. **Fix:** seed return state from explicit Shopify return/line IDs, never notes or names. Approval is insufficient proof that a selected line remains returnable.

4. **P1 — Recovery promise is false.** `lib/settlement/recovery.ts:51` resumes `settlement_approvals`, not defect approvals; `:75` resumes existing operations. Nothing resumes confirmation, label, email, or admission after P:73 consumes approval. Even transient admission failure becomes stranded after cron exclusion. **Fix:** persist pending obligations atomically with acceptance and give recovery explicit submission-scoped work through completion.

5. **P1 — Shipment ownership migration is necessary now.** Dashboard reads `order.locator` (`app/dashboard/components/ReturnsTable.tsx:42`); tracking candidates require it (`db/queries.ts:185`). Amphora sync skips Spain (`app/api/cron/amphora-sync/route.ts:168`), so it cannot supply missing state. Existing locators instead display another parcel. **Fix:** move shipment method, tracking, destination, and lifecycle readers/writers to submission-owned records. Deferring this in §8 preserves the root weakness.

6. **P1 — Cancellation has no defect contract.** Before admission, the handler unconditionally cancels Amphora and treats its 404 as fatal except for SELF (`lib/server/handlers/customer/cancelReturn.ts:95`). Defects intentionally have no Amphora ticket. It also reads order tracking (`:71`) and claims all current submissions (`:78`). **Fix:** cancel a specified submission using its owned bookings and movement evidence, serialized against confirmation/admission; record what happens to consumed approval.

7. **P1 — One-use is not end-to-end idempotency.** P:75’s unspecified row-count check must abort SQL, not throw after commit as `lib/server/submissionScope.ts:89` does. Accepted-but-unconfirmed rows remain editable because `rowNotHeldBySettlement` requires a return-line ID (`:37`). A label PK cannot prevent duplicate external registrations (`shipping.ts:327` precedes persistence at `:350`). **Fix:** specify database-enforced ownership, atomic rollback, and durable claimed external effects; double-taps must resolve to the same submission and result.

8. **P1 — Address-form reuse breaks its assumptions.** `secondWindowForm.tsx:30` requires the normal wizard; `:44` shows delivery only for already-selected CAMBIO rows. Defect actions are written later. Its summary uses normal basket/fee terms. `exchangeOrderInput.ts:119` then reads mutable order addresses. **Fix:** extract address fields from wizard/summary logic and freeze submission addresses at acceptance. Also specify `changed/new_variant_title` writes: `recordConfirmation` does not supply them (`submissionScope.ts:281`).

9. **P2 — Email reports insufficient evidence.** Settlement can return `goods-pending` or `unresolved` (`settle.ts:49`), neither proving shipment. Existing Postmark transport returns only HTTP status (`shipping.ts:276`), with no MessageID lookup. **Fix:** persist submission-bound message identity, locale and provider result; derive wording from recorded exchange outcomes. [Postmark supports metadata-based lookup](https://postmarkapp.com/developer/api/messages-api#outbound-message-search).

**§6 answer:** plan and execute existing `process_goods` with `NOT_RESTOCKED` after successful replacement creation, given the stated completed-inspection authority. It requires reverse fulfillment and an OPEN return (`plan.ts:233`, `:301`, `:335`), not Amphora. Skipping it makes exchange completion alone mark rows refunded (`ledger.ts:1035`) while Shopify stays open. If workshop receipt must gate processing, persist that obligation and authority now. [Shopify distinguishes processing](https://shopify.dev/docs/api/admin-graphql/latest/mutations/returnProcess) from [closing](https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/returnClose).