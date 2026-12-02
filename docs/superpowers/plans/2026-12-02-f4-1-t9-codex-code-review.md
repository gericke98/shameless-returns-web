# F4-1 T9 — Codex code review (one round, against the approved T9 plan)

Diff `9bdfd5b..45d2ac1`. Coordinator's own gates on 45d2ac1: tsc 0, eslint 0/0, single-fork 171 files / 1955 passed (1 skipped), build 26 steps / 1 workflow.

**NOT SHIP for T9 as part of F4-1.** I found two high-priority defects, three implementation/test gaps, and one minor spec mismatch. No files were edited.

1. **P1 — PATCH: an incomplete SKU response permanently fails the submission.**  
   [agreementCheck.ts:102](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/agreementCheck.ts:102), [queries.ts:755](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/db/queries.ts:755).

   `getVariantSkusByIds` treats missing `data.nodes`, or an incomplete node list, as absent SKUs. `checkAgreement` turns that into a `FatalError`.

   **Scenario:** a processing submission has valid variants and refundable quantities → Shopify answers HTTP 200 with `{data:{}}` → the reader returns `{}` → the real engine records `refused` and changes the submission to `failed`. Recovery and operator redispatch are then unavailable, although no authoritative response established a missing SKU.

   **Reproduced through the real reader, check, engine and migration.** This is a **defect the spec missed in the reused reader**: an unsuccessful read becomes a definitive refusal.

2. **P1 — PATCH: stale-checkout settlement can consume the entire Amphora cron invocation.**  
   [checkoutSettlement.ts:181](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/checkoutSettlement.ts:181), [checkoutSettlement.ts:298](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/server/checkoutSettlement.ts:298), [route.ts:101](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/app/api/cron/amphora-sync/route.ts:101).

   The deadline is checked only between candidates. It is never passed into or enforced around Stripe retrieve/expire calls. The installed Stripe client defaults to an **80-second request timeout**, while this cron has `maxDuration = 60`.

   **Scenario:** one stale proposal is selected → its first Stripe read stalls → the invocation reaches its platform limit before `getAmphoraReturns` runs → all Amphora status processing and the SELF sweep are skipped. The advertised 15-second allocation provides no bound.

   An in-memory check exceeded its supplied deadline and still reported `budgetExhausted: false`. This is a **defect the spec missed in deadline enforcement**.

3. **P2 — PATCH: downstream configuration still blocks independent resolution application.**  
   [recovery.ts:170](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/recovery.ts:170).

   The candidate query now includes unapplied confirmations independently, but `recoverLifecycles` still requires the next undispatched effect’s configuration before starting any run.

   **Scenario:** Shopify is `resolved/confirmed`, `applied_at = NULL`; Amphora create is next and its credentials are absent → recovery selects the submission, then skips it for Amphora configuration → Shopify’s resolution remains unapplied despite Shopify being readable.

   **Reproduced:** zero run starts and `applied_at` remained null. This **violates T9.3’s independent application obligation**.

4. **P2 — PATCH: the ambiguous/reconcile path bypasses the required completion path.**  
   [effects.ts:680](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/effects.ts:680).

   When reconciliation finds confirmation but `recordConfirmed` loses its guard, execution falls through to `markUnknown` and returns a fabricated `unknown` answer. It does not reload through `finish`.

   **Scenario:** Amphora dispatch is ambiguous → reconciliation finds its return → another invocation marks the effect unknown and an operator confirms it → the claimant’s confirmation loses to `resolved` → the claimant returns `unknown`, with the operator confirmation still unapplied.

   **Reproduced:** authoritative row `resolved/confirmed`, `applied_at = NULL`, zero adoption calls. This **violates T9.3’s single-exit requirement** and unnecessarily stops the run.

5. **P2 — PATCH: the required paid-checkout race is not established by these tests.**  
   [checkoutSettlementRaces.test.ts:160](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/checkoutSettlementRaces.test.ts:160), [checkoutSettlementRaces.test.ts:190](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/tests/checkoutSettlementRaces.test.ts:190).

   “Webhook accepts first” awaits acceptance completely before starting B. It exercises no overlapping transactions. “B supersedes first” bypasses `proposeAgreement` and directly supersedes an already-paid A; it explicitly expects A to lose its lines.

   **Failure scenario the gate cannot detect:** expiry/settlement protection regresses → B releases paid A while its webhook is pending → the B-first test still passes because it expects that outcome, while the other test remains sequential.

   This **violates T9.2’s required two-connection verification that a paid session is never released**. The missing B-first revert proof is not separately an explicit requirement.

6. **P3 — PATCH: the lifecycle’s SKU read remains on the retired API version.**  
   [queries.ts:728](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/db/queries.ts:728), called by [agreementCheck.ts:102](/Users/santiagogerickeparga/Proyectos/1_Shameless/shameless-returns-web/lib/lifecycle/agreementCheck.ts:102).

   An Amphora-planned agreement sends its SKU query to `2025-01`, rather than the approved explicit `2026-01` endpoint. This **violates round-2 closure R2-1**. I am not claiming a current behavioral difference from Shopify’s fall-forward behavior.

The seven declared deviations judge as follows:

| Deviation | Judgment |
|---|---|
| 1. Proposal transaction and legacy catch landed in T9.1 | Accepted; commit placement does not change the approved mechanism. |
| 2. Sequential acceptance race; B-first proof limitations | Not accepted as satisfying the required race gate; finding 5. |
| 3. SOAP/customs work moved into T9.5; customs reads frozen sender | Accepted; it preserves the checked booking. |
| 4. Frozen-data revert proof exercised at `onConfirmed` | Accepted; that is the shared application boundary, including adoption. |
| 5. `completeMapping` placement and notification cast | Accepted; the cast does not change the structurally compatible exchange data. |
| 6. Retired SKU endpoint; shared mutation gained fields | Endpoint deviation rejected. Mutation sharing itself is acceptable; the quantity field exists in the [official 2026-01 schema](https://shopify.dev/docs/api/admin-graphql/2026-01/objects/ReturnLineItem). |
| 7. Refuse every decision on a failed parent | Required by approved T9.4, not a new deviation. |

Per approved mechanism:

| Mechanism | Judgment and evidence |
|---|---|
| Holder index and cascading state FK | **FOUNDATION** — `drizzle/0017_return_lifecycle.sql:86`. |
| Two-statement proposal replacement | **FOUNDATION** — `lib/server/submissionScope.ts:122`. |
| Stripe status evidence, session CAS and shared acceptance | **FOUNDATION** — `lib/server/checkoutSettlement.ts:194`; deadline enforcement remains **PATCH**, finding 2. |
| `settledOf` / `finish` application boundary | **PATCH** — `lib/lifecycle/effects.ts:680`; one losing confirmation path bypasses it. |
| Resolution-ID fencing | **FOUNDATION** — `lib/lifecycle/effects.ts:779`. |
| Independent unapplied-confirmation recovery | **PATCH** — `lib/lifecycle/recovery.ts:170`; downstream configuration still gates it. |
| Atomic terminal outcome, consequence and alerts | **FOUNDATION** — `lib/lifecycle/effects.ts:214`. |
| Failed-parent decision refusal and release instructions | **FOUNDATION** — `lib/lifecycle/resolveEffect.ts:80`. |
| Confirmation-time missing-label alert | **FOUNDATION** — `lib/lifecycle/providers/correosLabel.ts:119`. |
| Whole-agreement preflight | **PATCH** — `lib/lifecycle/agreementCheck.ts:102`; incomplete SKU evidence becomes definitive refusal. |
| Frozen request propagated through confirmation/adoption | **FOUNDATION** — `lib/lifecycle/providers/shopifyReturn.ts:363`. |
| Complete identity/quantity mapping and pagination | **FOUNDATION** — `lib/lifecycle/providers/shopifyReturn.ts:111`. |
| Total return payload construction | **FOUNDATION** — `lib/returnPayload.ts:166`. |
| Submission-scoped parcel and exchange | **FOUNDATION** — `lib/lifecycle/agreementCheck.ts:139`, `lib/lifecycle/providers/notify.ts:88`. |
| Transactional migration inside cutover barrier | **FOUNDATION** — `drizzle/0017_return_lifecycle.sql:24`. |
| Distinct fixture row identities | **FOUNDATION** — `tests/submissionsDb.test.ts:58`. |
| Real-runtime two-label stop test | **FOUNDATION** — `tests/lifecycleRuntime.integration.test.ts:569`. |
| Explicit lifecycle API-version pin | **PATCH** — `db/queries.ts:728`; incomplete adoption of the required pin. |

The official primitives fit the approved design: [Stripe expiration](https://docs.stripe.com/api/checkout/sessions/expire), [PostgreSQL statements and transactions](https://www.postgresql.org/docs/16/queries-with.html), and the installed Workflow start-hook, step and error APIs. No replacement agent framework is needed.

I read the approved plan, all three prior reviews, the diff, all 55 touched files, and their tests. **No requested local input was unavailable.** `.claude/skills/` does not exist. Full Shopify schema validation was unavailable because the toolkit entry call required approval under an approval-never policy; the versioned quantity documentation opened successfully.

TypeScript and ESLint on the reviewed production files passed. Four focused in-memory checks reproduced findings 1–4. I did not run the full suite, pg16 cluster tests or artifact-producing build under the read-only restriction. Git status remained clean; `diff --check` reported two added blank lines at EOF.

## Fix round (2026-12-02) — all six findings closed, plus F7
Commits on `feat/f4-1-lifecycle`: 7b9de0c (F1+F6 lifecycle SKU reader on 2026-01; absence only from a complete answer,
anything else retries), d669a79 (F2 per-call Stripe timeout = remaining budget, `maxNetworkRetries: 0`), 6c75ae2 (F3
config gate skipped while a confirmation is unapplied), ade6060 (F4 lost outcome → reload → `finish`; `markUnknown`
fenced by claim token), d804975 (F5 two-connection overlapping races, both orders; the "A loses lines" test deleted),
492d151 (EOF), 4729b02 (F7 #313313: cancel + SELF pin use `return_shipments.amphora_return_id`; SELF-404 tolerance gone).
Each with a revert proof (see agent report). Coordinator's gates on 4729b02: tsc 0, eslint 0, diff --check clean,
single-fork 173 files / 1980 passed, build 26 steps / 1 workflow. All mechanisms judged FOUNDATION.
Open for Santi (from the fix round):
1. Pre-lifecycle submissions have no `return_shipments` row → customer cancel refuses + alerts after cutover.
2. The effect claim does not check a cancellation hold: a SELF `amphora_create` can dispatch after cancel read `none`.
3. `lib/amphoraWebhook.ts` derives our order from the `SHP ` prefix (name fallback for `RET`); should look up the stored id.
4. F3: if the confirmation's own provider is unconfigured, recovery restarts the run every tick.
**Decided 2026-12-02 (Santi):** (1) backfill stored Amphora ids at cutover (script after 0017, by-id confirmation, unresolved listed for ops); (2)–(4) all built in F4-1 (claim guard refuses under a cancellation hold; webhook resolves by stored id; recovery gates on the confirmation's own provider). Build round G1–G4 delegated.
**Built 2026-12-02** (all FOUNDATION, revert-proved; my gates on `fab278c`: tsc 0, eslint 0, diff --check clean,
single-fork 175/1995, build 26 steps): G4 `b22c357`, G2 `9fffb85` + `fab278c` (hold and claim serialise on the shipment
row lock), G3 `f3e9048`, G1 `682d761` (cutover step 6a). Still open: amphora-sync matcher parses `SHP` (PATCH);
backfill treats RET + Amphora's SHP shadow as ambiguous; SHP-shadow webhooks will each raise one orphan alert.
**Decided 2026-12-02 (Santi):** backfill takes the record whose `external_id` = our order id (shadows with null are Amphora's channel records); amphora-sync matcher resolves by stored id; an unstored webhook id is read by id — null `external_id` logs, ours alerts, failed read alerts. Round H delegated.
**Round H (2026-12-02):** H1 `6a6ecae` (backfill owns by our external_id; RET + null shadow → RET written, superseding
the "goes to ops" note in the plan's G1 step), H3 `0b7fa3c` (unstored webhook id read by id: null external_id logs,
ours/absent/failed read alerts). My gates on 0b7fa3c: tsc 0, eslint 0, 175/2000, build ok.
**H2 STOPPED — CUTOVER BLOCKER:** the lifecycle sets Amphora `external_id` = SUBMISSION id (`amphoraCreate.ts:105`);
the amphora-sync matcher (`lib/amphoraReturnMatch.ts:94`) flags external_id ≠ order id as `external-id-mismatch` and
refuses the order. After cutover every lifecycle Amphora return would get no status sync, be held by auto-approve and
skipped by the shortfall sweep. Those callers (auto-approve, receiptShortfallSweep, watch-amphora-carriers) are
per-ORDER and join by `SHP <id>`; moving them to stored ids is a per-submission rework. Decision pending (Santi).
**Decided 2026-12-02 (Santi): H2 = readers go per submission.** amphora-sync, auto-approve and the shortfall sweep resolve
each return by `return_shipments.amphora_return_id`, per submission; cutover gate = backfill ops list worked to empty.
HEAVY tier: one plan (from a mechanical inventory at `0b7fa3c`) → Codex plan review (≤2 rounds) → build.
**Placement (2026-12-02):** H2 is F4-3 as already planned (rev 3 §F: "F4-3 matcher/sync/webhook by stored ids + field
authority"; §D field authority), and the single-deploy cutover means F4-1 never ships without it. So it is not an F4-1
blocker: F4-1 is complete at `0b7fa3c` (every F4-1 mechanism FOUNDATION; the matcher's `SHP` parse is F4-3's to remove).
Santi's "readers go per submission" decision is F4-3's design input. Mechanical inventory for the F4-3 plan:
`2026-12-02-f4-3-reader-inventory.md` (at `0b7fa3c`). Facts it adds to F4-3: `getAmphoraReturns` reads ONE page
(no `next_url`); nothing writes `return_shipments.status/last_tracking_*/cancelled_at` yet; per-order status readers
are `cancelEligibility`, dashboard, `trackingStatus` (portal panel) and tracking-sync (Correos) — F4-2's;
`receipt_shortfalls` has no submission column; legacy submissions recorded lazily after cutover get no shipment row.
