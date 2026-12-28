// Every route's time, in ONE place (F4 cutover D8-A, R2-7/R2-8).
//
// A route has two numbers: its platform limit (`maxDuration`, seconds) and the
// share of it the route's WORK may spend — every external read, every
// dispatch — as ONE end-to-end `Budget` created on the handler's first line
// (lib/budget.ts) and passed through everything it calls. What is left
// (`maxDuration − work`) is the RESERVE: the durable writes and the report
// that must still happen after the work budget is spent. A call started under
// the work budget gets `min(remaining, 10 s)` as its timeout, so no call ever
// runs past the work deadline into the reserve.
//
// Next.js reads a route's `export const maxDuration` from the file's AST and
// accepts only a literal (node_modules/next/dist/build/analysis/
// get-page-static-info.js: an identifier is "Unknown identifier" and the
// default is used), so the route keeps its literal and this table states the
// same number; tests/routeBudgets.test.ts parses every route and fails when
// the two differ, when a route's work does not fit its limit with the
// reserve, or when a route builds a budget of its own instead of this one.
//
// NOT "use server".
import { Budget } from "@/lib/budget";

/** The least reserve any route keeps after its work budget: one call's timeout. */
export const MIN_RESERVE_MS = 10_000;
/** And at least this share of the limit (cold start, the final writes, the report). */
export const MIN_RESERVE_SHARE = 0.15;

export type RouteBudgetSpec = {
  /** The route file, relative to the repository root. */
  file: string;
  /** Must equal the file's `export const maxDuration` literal. */
  maxDurationS: number;
  /**
   * The route's ONE work budget, or null for a route that starts no budget —
   * with `unbudgeted`, why its work is bounded without one.
   */
  workMs: number | null;
  unbudgeted?: string;
  /** Named caps inside the work budget (`Budget.share`): each only shortens it. */
  shares?: Readonly<Record<string, number>>;
};

export const ROUTE_BUDGETS = {
  "cron/amphora-sync": {
    file: "app/api/cron/amphora-sync/route.ts",
    maxDurationS: 60,
    workMs: 50_000,
    // Stripe's bookkeeping may not starve the Amphora refresh: each phase's cap.
    // R1-A10: the refresh pages stop at 40 s, so the effect starts and the
    // evidence report always have the rest of the 50 s.
    shares: { staleProposals: 15_000, payLinks: 5_000, refresh: 40_000 },
  },
  "cron/receipt-shortfalls": {
    file: "app/api/cron/receipt-shortfalls/route.ts",
    maxDurationS: 60,
    workMs: 45_000,
    // The parcel reads and the Shopify read may not starve each parcel's decision.
    shares: { refresh: 25_000, shopify: 10_000 },
  },
  "cron/auto-approve": {
    file: "app/api/cron/auto-approve/route.ts",
    maxDurationS: 300,
    // F4-3 R2-9 (accepted): 60 s of reads, admission and dispatch; the rest of
    // the limit is margin — anything admitted and not run is recovery's.
    workMs: 60_000,
  },
  "cron/settlement-recovery": {
    file: "app/api/cron/settlement-recovery/route.ts",
    maxDurationS: 300,
    workMs: 200_000,
  },
  "cron/lifecycle-recovery": {
    file: "app/api/cron/lifecycle-recovery/route.ts",
    maxDurationS: 120,
    workMs: 80_000,
  },
  "cron/tracking-verify": {
    file: "app/api/cron/tracking-verify/route.ts",
    maxDurationS: 90,
    workMs: 60_000,
  },
  "cron/tracking-sync": {
    file: "app/api/cron/tracking-sync/route.ts",
    maxDurationS: 300,
    // One Correos lookup takes up to 10 s; a backlog of 84 would need 840 s.
    workMs: 240_000,
  },
  "cron/pickup": {
    file: "app/api/cron/pickup/route.ts",
    maxDurationS: 300,
    // Plan 2026-12-23-f4-pickup-integration.md §5.2 (initial allocation): ONE
    // absolute work deadline; discovery, the reread and proposal construction
    // each at most their share, dispatch the rest. The 60 s reserve keeps
    // housekeeping, coverage and the digests reachable after the work.
    workMs: 240_000,
    shares: { discovery: 60_000, reread: 60_000, proposals: 60_000 },
  },
  "cron/ops-alerts": {
    file: "app/api/cron/ops-alerts/route.ts",
    maxDurationS: 60,
    workMs: null,
    unbudgeted: "at most OPS_ALERT_DISPATCH_LIMIT (5) sends per run, each with a 5 s timeout (lib/server/opsAlert.ts)",
  },
  "webhooks/amphora": {
    file: "app/api/webhooks/amphora/route.ts",
    maxDurationS: 30,
    workMs: 20_000,
  },
  "webhooks/stripe": {
    file: "app/api/webhooks/stripe/route.ts",
    maxDurationS: 60,
    workMs: null,
    unbudgeted: "one Stripe event per request; its effects are durable rows sent by their own executors",
  },
  "page/[id]": {
    file: "app/[id]/page.tsx",
    maxDurationS: 60,
    workMs: null,
    unbudgeted: "the portal page and its server actions; each action with a provider read carries its own call timeout",
  },
} as const satisfies Record<string, RouteBudgetSpec>;

export type RouteName = keyof typeof ROUTE_BUDGETS;
export type BudgetedRoute = { [K in RouteName]: (typeof ROUTE_BUDGETS)[K]["workMs"] extends number ? K : never }[RouteName];

/** The route's work budget, in ms. */
export function workMsOf(route: BudgetedRoute): number {
  return ROUTE_BUDGETS[route].workMs as number;
}

/** The route's ONE work budget, created now (the handler's first line). */
export function routeBudget(route: BudgetedRoute, clock: () => number = () => Date.now()): Budget {
  return Budget.of(workMsOf(route), clock);
}

type SharedRoute = { [K in RouteName]: (typeof ROUTE_BUDGETS)[K] extends { shares: object } ? K : never }[RouteName];

/** A named share of a route's budget (`ROUTE_BUDGETS[route].shares`): never past the route's own deadline. */
export function shareOf<R extends SharedRoute>(budget: Budget, route: R, share: keyof (typeof ROUTE_BUDGETS)[R]["shares"]): Budget {
  const shares = ROUTE_BUDGETS[route].shares as Readonly<Record<string, number>>;
  return budget.share(shares[share as string]);
}
