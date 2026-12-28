// How complete a consumer's evidence was (F4 cutover R2-8, D8-A): typed, per
// source, one contract for the three consumers that read registrations from
// Amphora — amphora-sync, the receipt sweep and auto-approve.
//
// A read either answered (a complete by-id read: the record, or its proven
// absence) or did not, and a read that did not is classified by its OWN typed
// failure (lib/server/amphoraListing.ts), never by text:
//   budget-exhausted     the caller's deadline ran out (not the provider's fault);
//   provider-unreadable  Amphora or the environment did not give a complete read;
//   error                anything else threw (no typed failure).
// A registration the route never reached (its budget ran out first) is
// `unattempted` — separate from one it asked about and could not read.
//
// The aggregate status is decided from those counts only:
//   none              nothing to read;
//   complete          every registration asked about answered, none unattempted;
//   budget-exhausted  nothing answered, and every miss is the budget's;
//   unreadable        nothing answered, and some miss is the provider's (or an error);
//   partial           some answered, some did not (or were not reached).
// Anything but none/complete is alerted DURABLY (the outbox), once per UTC day
// per consumer, source and status — loud enough to notice, never per run.
//
// NOT "use server". Pure but for `readStatuses`, which only classifies a caller's read.
import { BudgetExhausted, type Budget } from "@/lib/budget";
import { describeError } from "@/lib/describeError";
import type { ListingFailureKind } from "@/lib/server/amphoraListing";
import type { OrdersFailure, OrdersRead } from "@/lib/server/amphoraOrdersListing";
import type { RefreshOutcome } from "@/lib/parcels/refresh";

export type ReadMissClass = "budget-exhausted" | "provider-unreadable" | "error";
export type HealthStatus = "none" | "complete" | "partial" | "unreadable" | "budget-exhausted";

export type RegistrationReadHealth = {
  source: "amphora-registrations";
  status: HealthStatus;
  /** Registrations whose read answered (refreshed, absent, or answered and not written). */
  answered: number;
  /** Registrations asked about whose read did not answer, by id and typed failure. */
  missed: Array<{ registrationId: string; class: ReadMissClass; failure: ListingFailureKind | null }>;
  /** Registrations the route never reached: its work budget ran out first. */
  unattempted: string[];
  /**
   * P2 (R1): false when `unattempted` names only the first of them (a route
   * that lists one more page of ids, not the whole remainder) — more exist.
   */
  unattemptedComplete: boolean;
  /** Registrations with nothing to read (not live, no Amphora id). */
  notReadable: number;
  /** The work the answered reads committed (a dry run's answered reads are projected, never written). */
  committed: { refreshed: number; absent: number; notWritten: number; projected: number };
};

export function missClass(o: Extract<RefreshOutcome, { kind: "unreadable" }>): ReadMissClass {
  if (o.failure === null) return "error";
  return o.failure.kind === "budget-exhausted" ? "budget-exhausted" : "provider-unreadable";
}

/** One registration read's outcome: a refresh's, or a dry run's projection of an answered read. */
export type ReadOutcome = RefreshOutcome | { kind: "projected"; registrationId: string };

/** Aggregate one consumer's registration reads. `unattempted`: ids it never got to. */
export function registrationReadHealth(
  outcomes: readonly ReadOutcome[],
  unattempted: readonly string[] = [],
  /** false when `unattempted` is a truncated listing (more were not reached). */
  unattemptedComplete = true
): RegistrationReadHealth {
  const missed: RegistrationReadHealth["missed"] = [];
  const committed = { refreshed: 0, absent: 0, notWritten: 0, projected: 0 };
  let notReadable = 0;
  for (const o of outcomes) {
    switch (o.kind) {
      case "refreshed":
        committed.refreshed += 1;
        break;
      case "absent":
        committed.absent += 1;
        break;
      case "projected":
        committed.projected += 1;
        break;
      case "stale-observation":
      case "number-claim-lost":
      case "membership-changed":
      case "contested":
        committed.notWritten += 1;
        break;
      case "not-refreshable":
        notReadable += 1;
        break;
      case "unreadable":
        missed.push({ registrationId: o.registrationId, class: missClass(o), failure: o.failure?.kind ?? null });
        break;
      default: {
        const never: never = o;
        throw new Error(`registrationReadHealth: unhandled outcome ${JSON.stringify(never)}`);
      }
    }
  }
  const answered = committed.refreshed + committed.absent + committed.notWritten + committed.projected;
  return {
    source: "amphora-registrations",
    status: statusOf(answered, missed.map((m) => m.class), unattempted.length),
    answered,
    missed,
    unattempted: [...unattempted],
    unattemptedComplete,
    notReadable,
    committed,
  };
}

function statusOf(answered: number, misses: readonly ReadMissClass[], unattempted: number): HealthStatus {
  if (answered === 0 && misses.length === 0 && unattempted === 0) return "none";
  if (misses.length === 0 && unattempted === 0) return "complete";
  if (answered > 0) return "partial";
  return misses.every((c) => c === "budget-exhausted") ? "budget-exhausted" : "unreadable";
}

/** One Shopify return-status read (a batch): answered, or why not. */
export type ShopifyStatusHealth = {
  source: "shopify-return-statuses";
  status: Exclude<HealthStatus, "partial">;
  requested: number;
  /** Return gids the complete answer did not contain (each is its own line's evidence gap). */
  absent: string[];
  /** Why the read did not answer: the budget, or the provider (a failed request). */
  detail: string | null;
};

export function shopifyStatusHealth(requested: readonly string[], read: StatusRead): ShopifyStatusHealth {
  if (requested.length === 0) return { source: "shopify-return-statuses", status: "none", requested: 0, absent: [], detail: null };
  if (read.kind === "answered") {
    return {
      source: "shopify-return-statuses",
      status: "complete",
      requested: requested.length,
      absent: requested.filter((id) => read.statuses[id] === undefined),
      detail: null,
    };
  }
  return {
    source: "shopify-return-statuses",
    status: read.kind,
    requested: requested.length,
    absent: [],
    detail: read.kind === "unreadable" ? read.detail : "the work budget ran out before the read",
  };
}

export type StatusRead =
  | { kind: "answered"; statuses: Record<string, string | undefined> }
  | { kind: "budget-exhausted" }
  | { kind: "unreadable"; detail: string };

/**
 * One Shopify return-status read under the route's budget, as a typed value:
 * spent before or during the read → budget-exhausted (nothing asked or the
 * deadline cut it); any other failure → unreadable. Never throws.
 */
export async function readStatuses(
  read: (ids: readonly string[], budget: Budget) => Promise<Record<string, string | undefined>>,
  ids: readonly string[],
  budget: Budget
): Promise<StatusRead> {
  if (ids.length === 0) return { kind: "answered", statuses: {} };
  if (budget.exhausted()) return { kind: "budget-exhausted" };
  try {
    return { kind: "answered", statuses: await read(ids, budget) };
  } catch (error) {
    if (error instanceof BudgetExhausted) return { kind: "budget-exhausted" };
    return { kind: "unreadable", detail: describeError(error) };
  }
}

/**
 * One pickup /orders read (plan 2026-12-23-f4-pickup-integration.md §5.1):
 * discovery (since the cursor) or the reread (every live order by id). A
 * listing read is complete or not at all, so its status is one of:
 *   none              nothing to read (no live order to reread);
 *   complete          every page answered — ids it did not return are
 *                     `absent`, a successful answer, never a failure;
 *   budget-exhausted  the route's own share ran out (not the provider's fault);
 *   unreadable        Amphora or the environment did not give a complete read.
 */
export type OrderListingHealth = {
  source: "amphora-orders-discovery" | "amphora-orders-reread";
  status: Exclude<HealthStatus, "partial">;
  /** Ids asked for (the reread); null for discovery, which asks by time. */
  requested: number | null;
  /** Asked for, and a complete read did not return them (successful absence). */
  absent: string[];
  /** The read's own typed failure, when it did not answer. */
  failure: OrdersFailure["kind"] | null;
  detail: string | null;
};

export function orderListingHealth(
  source: OrderListingHealth["source"],
  requested: readonly string[] | null,
  read: OrdersRead | null
): OrderListingHealth {
  const asked = requested === null ? null : requested.length;
  if (read === null) return { source, status: "none", requested: asked, absent: [], failure: null, detail: null };
  if (read.ok) return { source, status: "complete", requested: asked, absent: [...read.missing], failure: null, detail: null };
  const f = read.failure;
  return {
    source,
    status: f.kind === "budget-exhausted" ? "budget-exhausted" : "unreadable",
    requested: asked,
    absent: [],
    failure: f.kind,
    detail: `GET /${f.resource} page ${f.page}: ${f.detail} [${f.caller}, tenant ${f.tenant ?? "?"}]`,
  };
}

const isOrderListing = (h: { source: string }): h is OrderListingHealth =>
  h.source === "amphora-orders-discovery" || h.source === "amphora-orders-reread";

export type EvidenceConsumer = "amphora-sync" | "receipt-shortfalls" | "auto-approve" | "pickup";
export type HealthAlert = { dedupeKey: string; subject: string; body: string };

/**
 * The day an evidence alert is deduplicated by, with the calendar that
 * defines it (Codex review S5, 23 Dec). The amphora-sync, receipt-shortfalls
 * and auto-approve consumers keep their UTC day (`utcDay`); the pickup cron
 * passes the Madrid business date it already computed for every other
 * marker of its run (`madridDay`), so a day's pickup markers share one
 * boundary.
 */
export type AlertDay = { date: string; calendar: "UTC" | "Madrid" };
export const utcDay = (now: Date): AlertDay => ({ date: now.toISOString().slice(0, 10), calendar: "UTC" });
/** `date` is the caller's Madrid calendar date (lib/returnWindow.ts madridDate), YYYY-MM-DD. */
export const madridDay = (date: string): AlertDay => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`madridDay: not a calendar date: ${date}`);
  return { date, calendar: "Madrid" };
};

const LIST_MAX = 20;
const listed = (ids: readonly string[]) =>
  ids.length <= LIST_MAX ? ids.join(", ") : `${ids.slice(0, LIST_MAX).join(", ")} … and ${ids.length - LIST_MAX} more`;

/** The durable alert one incomplete source owes (null when none or complete). One per `at` day per consumer, source and status. */
export function healthAlert(
  consumer: EvidenceConsumer,
  health: RegistrationReadHealth | ShopifyStatusHealth | OrderListingHealth,
  at: AlertDay
): HealthAlert | null {
  if (health.status === "none" || health.status === "complete") return null;
  const day = at.date;
  const cal = at.calendar;
  const dedupeKey = `evidence-incomplete:${consumer}:${health.source}:${health.status}:${day}`;
  if (isOrderListing(health)) {
    const discovery = health.source === "amphora-orders-discovery";
    const why = health.status === "budget-exhausted" ? "the run's own time share ran out during the read" : "Amphora did not give a complete read";
    return {
      dedupeKey,
      subject: `[returns] ${consumer.toUpperCase()}: AMPHORA ORDERS ${discovery ? "DISCOVERY" : "REREAD"} ${health.status.toUpperCase()} (${day} ${cal})`,
      body: [
        discovery
          ? `Discovery could not read Amphora /orders since its cursor: ${why}.`
          : `The reread of ${health.requested} live outbound order(s) by id did not answer: ${why}.`,
        `Failure: ${health.failure}${health.detail ? ` — ${health.detail}` : ""}.`,
        discovery
          ? `Nothing was recorded: no order was skipped and the cursor did not move.`
          : `Nothing was written: every order keeps its stored facts until a run reads it.`,
        `The next run reads again; this alert is sent once per ${cal} day per status.`,
      ].join("\n"),
    };
  }
  if (health.source === "shopify-return-statuses") {
    return {
      dedupeKey,
      subject: `[returns] ${consumer.toUpperCase()}: SHOPIFY RETURN STATUSES ${health.status.toUpperCase()} (${day} ${cal})`,
      body: [
        `${consumer} could not read the Shopify status of ${health.requested} return(s): ${health.detail ?? health.status}.`,
        `Nothing was decided from Shopify for them this run (no investigation was opened on a read that did not answer).`,
        `The next run reads again; this alert is sent once per ${cal} day.`,
      ].join("\n"),
    };
  }
  const byClass = (c: ReadMissClass) => health.missed.filter((m) => m.class === c);
  const line = (c: ReadMissClass, what: string) => {
    const ms = byClass(c);
    return ms.length ? [`${what} (${ms.length}): ${listed(ms.map((m) => `${m.registrationId}${m.failure ? ` [${m.failure}]` : ""}`))}`] : [];
  };
  return {
    dedupeKey,
    subject: `[returns] ${consumer.toUpperCase()}: AMPHORA PARCEL READS ${health.status.toUpperCase()} (${day} ${cal})`,
    body: [
      `${consumer} read ${health.answered} parcel(s) from Amphora; ${health.missed.length} did not answer and ${health.unattemptedComplete ? "" : "at least "}${health.unattempted.length} were not reached.`,
      `Committed: ${health.committed.refreshed} refreshed, ${health.committed.absent} absent, ${health.committed.notWritten} answered but not written (a newer write won).`,
      ``,
      ...line("provider-unreadable", "Amphora did not give a complete read"),
      ...line("budget-exhausted", "The run's budget ran out during the read"),
      ...line("error", "The read threw"),
      ...(health.unattempted.length ? [`Not reached (${health.unattempted.length}): ${listed(health.unattempted)}`] : []),
      ``,
      `Nothing was decided for a parcel whose read did not answer: its stored facts stand until a run reads it.`,
      `This alert is sent once per ${cal} day per status.`,
    ].join("\n"),
  };
}
