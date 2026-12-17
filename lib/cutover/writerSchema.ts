// The schema a historical writer runs against (F4 cutover B6: plan 2026-12-16
// R2-1, Rev 3 D1-A — "separate historical import from live acceptance").
//
//   historical-import  the registration import of the cutover pause
//                      (lib/parcels/cutover.ts runRegistrationImport): drizzle/
//                      0018 is applied and 0019–0033 are NOT (lib/cutover/
//                      runbook.ts). It writes only what exists at that
//                      boundary:
//                        - no email language columns: drizzle/0030's census
//                          assigns every row it finds the order's stored
//                          language — the SAME rule a live legacy writer applies
//                          (lib/emailLanguage.ts orderRecordLanguage);
//                        - no stock holds: historical stock initialization has
//                          ONE owner after drizzle/0029 exists, the backfill
//                          (scripts/backfill-stock-holds.ts), whose own plan
//                          must be empty of actionable lines before activation.
//   final              every live writer after the cutover (the full schema):
//                      the language is written by the insert itself and the
//                      exchange lines are held in the same transaction.
//
// NOT a feature flag: the two values are the two schema boundaries a legacy
// writer is ever run at, each named by the runbook step that runs it.
export type WriterSchema = "historical-import" | "final";
