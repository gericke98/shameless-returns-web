// The lock every writer of a paid pre-S1 Stripe session's funding takes
// (plan 2026-12-15 rev 4.3 #5): scripts/fund-replacement-line.ts
// (lib/settlement/replacementFunding.ts) and W4
// (lib/settlement/legacyTermsApproval.ts) share ONE budget per session —
// amount_total − Σ replacement_funding_decisions − Σ legacy_terms_funding —
// so each takes this transaction-scoped lock before re-checking it. Several
// sessions are locked in sorted order.
//
// NOT "use server".
import { sql, type SQL } from "drizzle-orm";

export const sessionLock = (sessionId: string): SQL =>
  sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe-session:${sessionId}`}))`;
