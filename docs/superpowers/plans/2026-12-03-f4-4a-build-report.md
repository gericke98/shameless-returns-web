# F4-4a build report (implementer), commits 07de0b6..9e5772a

Interpretations / deviations claimed by the implementer:
1. G1 backfill is now read-only (suggests; --write throws "use registration-ops sheet → decide"), per rev 3 S1.
2. Open-shortfall CHECK added NOT VALID in 0018, validated in 0019; cutover binds open shortfalls before 0019.
3. Every admission (incl. dashboard manual settleRow) requires receipt coverage; an uncounted/short parcel can only be paid via `allocate`, capped by received.
4. Carrier stays 'CORREOS'; investigation resolution = type + ref id; supply stored as {"<sku>": units}; notification_history one row per order.
5. 0018 additions: partial unique on parcel_registrations.decision_id; `assert_true(ok, msg)` raising SQLSTATE RG001 (callers read the code); receipt_shortfalls.resolved_by + resolution_evidence.
6. With R3-5 lock order, installing a new generation waits behind an in-flight claim; F4-1 generation-race test rewritten.
7. Approved money-only payments on a CLOSED/processed Shopify return need an existing reservation; else held `receipt:closed_in_shopify_with_payable_lines`.
8. submissionForRow keeps old row checks, then needs a live parcel with a decision (else `no-parcel-decision`), replays recordLegacyParcel.
9. recordApprovedLegacySubmission requires approved rows in one live parcel; writes a parcel_decisions approval row, link, shipment; takes ownership of parcel lines (NULL → submission).
10. recordLegacyParcel covers the whole manifest: one legacy submission per Shopify return × tender; pre-existing submissions linked not duplicated; settled rows unowned + historical reservation; disposed/reconciled/no-action rows unowned.
11. Auto-approve route: typed hold reasons; armed runs open registration-level investigations only (coarser than the sweep); old silent CLOSED-hold test rewritten; order-name conflict alert removed from this route (amphora-sync still uses the matcher).
12. Shortfall sweep per registration; declared_qty = unreserved demand, received_qty = received − reserved; receiptObservation.ts, receiptShortfall.ts and its test deleted, logic in lib/parcels/receipt.ts.
13. Postcondition (e) checks AMPHORA/SELF only (nothing identifies "pre-registered CORREOS"); (i) checks rows of a `--residual` CSV produced by `reconcile-legacy --population unrefunded-unowned`; (c) also implements R3-2 census coverage.
14. Census sheet suggests one parcel per order when one Shopify return and ≤1 Amphora record and ≤1 label; operator fills `parcel`.

Not built / thinner: registration-ops cancel does not refund members' Stripe charges (prints failed Shopify return cancels); SELF cutover fixtures only verified legacy_order shape (no unverified/override fixtures); reissue keeps reserved rows in the superseded parcel; real Shopify order.returns reader never run live; pre-registration-off CORREOS lifecycle test existence not re-checked.
Gates claimed: tsc 0, eslint clean, 180 files / 2050 tests (1 skipped) single-fork, build "26 steps, 1 workflow".
