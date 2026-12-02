/**
 * May this order be settled without a human looking at it?
 *
 * Pure — no db, no network, no env, no clock. Every input is passed in so the
 * whole decision is unit-testable, because this function is the only thing
 * standing between an automated cron and someone's money.
 *
 * It answers TWO independent questions, and needs both:
 *   · did the goods come back?      — Amphora's `quantity_received`
 *   · have we already paid?          — the Shopify return status
 * Amphora knows nothing about the second. A gate built only on Amphora would
 * have re-refunded ~49 customers on its first run (see the design doc).
 */
import type { InvestigationCause, ReceiptOutcome } from "@/lib/parcels/receipt";

/** The only statuses that mean "the warehouse has our garments".
 *
 *  An ALLOWLIST on purpose. Across 143 live returns not one EXCEPTION* or
 *  FINISHED_REJECTED exists, so we have never seen what a rejected return looks
 *  like on the wire. A blocklist would pay out on any status we failed to
 *  predict; this refuses everything it does not recognise. */
export const WAREHOUSE_STATUSES = new Set(["RECEIVED", "PROCESSING_WAREHOUSE", "FINISHED"]);

const MS_PER_DAY = 86_400_000;

/**
 * One pending row of ONE parcel (registration), with the receipt outcome the
 * parcel's aggregate decision gave it (lib/parcels/receipt.ts — F4-4a §4).
 */
export type GateLine = {
  id: string;
  return_id: string | null;
  refunded: boolean | null;
  confirmed: boolean | null;
  /** The parcel decision for this row; null = it travels in no live parcel. */
  receipt: ReceiptOutcome | null;
};

export type GateAmphoraReturn = {
  internal_status: string;
  time_received?: string | null;
};

export type GateInput = {
  /** The pending rows of one registration. */
  lines: GateLine[];
  /** The registration's OWN Amphora record, read by its stored id. */
  amphora: GateAmphoraReturn | null;
  /** Shopify `Return.status` by return gid. A gid ABSENT from this map could
   *  not be read, and must never be treated as OPEN. */
  shopifyReturnStatus: Record<string, string | undefined>;
  now: Date;
  graceDays: number;
};

export type GateVerdict =
  | { settle: true; lines: GateLine[] }
  | {
      settle: false;
      reason: string;
      /** Set when the hold is an investigation cause (R3-6): a person must look. */
      investigate?: InvestigationCause;
    };

/** Amphora sends both bare local stamps and offset-aware ones. Read a bare one
 *  as UTC so this decides the same on a laptop and in a Vercel function. */
export function parseAmphoraStamp(stamp: string | null | undefined): number | null {
  if (!stamp) return null;
  const iso = /[Z+]|-\d{2}:\d{2}$/.test(stamp) ? stamp : `${stamp}Z`;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function decideAutoApprove(input: GateInput): GateVerdict {
  const pending = input.lines.filter((l) => l.confirmed === true && !l.refunded);
  if (pending.length === 0) return { settle: false, reason: "nothing-to-settle" };

  // Did the goods come back? The parcel's aggregate receipt decision, per SKU
  // and net of every reservation (F4-4a): a row is covered only when the
  // whole parcel's unreserved demand of its SKU is.
  for (const line of pending) {
    if (line.receipt !== "covered") {
      const outcome = line.receipt ?? "no_registration_record";
      return {
        settle: false,
        reason: `receipt:${outcome}:${line.id}`,
        // `short` is a shortfall case (the sweep's), not an investigation.
        ...(outcome === "short" ? {} : { investigate: outcome }),
      };
    }
  }

  const ret = input.amphora;
  if (!ret) return { settle: false, reason: "receipt:no_registration_record", investigate: "no_registration_record" };
  const status = String(ret.internal_status ?? "").trim().toUpperCase();
  if (!WAREHOUSE_STATUSES.has(status)) {
    return { settle: false, reason: `status-not-in-warehouse:${status || "(empty)"}` };
  }
  const receivedAt = parseAmphoraStamp(ret.time_received);
  if (receivedAt == null) return { settle: false, reason: "no-receipt-timestamp" };
  if (input.now.getTime() - receivedAt < input.graceDays * MS_PER_DAY) {
    return { settle: false, reason: "within-grace" };
  }

  // Have we already paid? `refunded` above is OUR record of that, and it drifts:
  // anything settled in the Shopify admin never comes back through the button.
  for (const line of pending) {
    if (!line.return_id) return { settle: false, reason: `missing_return_identity:${line.id}`, investigate: "missing_return_identity" };
    const shopify = input.shopifyReturnStatus[line.return_id];
    if (shopify === undefined) {
      return { settle: false, reason: `unreadable_shopify_read:${line.return_id}`, investigate: "unreadable_shopify_read" };
    }
    // A pending (unreserved) payable line on a CLOSED return: we may already
    // have paid outside the ledger, or never — a person decides (R3-6).
    if (shopify === "CLOSED") {
      return {
        settle: false,
        reason: `closed_in_shopify_with_payable_lines:${line.return_id}`,
        investigate: "closed_in_shopify_with_payable_lines",
      };
    }
    if (shopify !== "OPEN") {
      return { settle: false, reason: `non_open_shopify_return:${shopify}`, investigate: "non_open_shopify_return" };
    }
  }

  return { settle: true, lines: pending };
}
