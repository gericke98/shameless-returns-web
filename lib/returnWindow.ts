// The return window (Santi, 2026-12-07), as the published policy states it:
// a customer may return or exchange within 15 calendar days of RECEIVING the
// order. The day of reception is the carrier's delivery date Shopify records on
// each fulfillment (`Fulfillment.deliveredAt`), counted in Madrid's calendar.
//
// Campaigns extend the window for orders PLACED in a date range, up to a fixed
// last day. A person may also extend ONE order (drizzle/0038,
// scripts/extend-window.ts). The latest deadline wins. Both are explicit data,
// never inferred from tags or copy.
//
// An order with no delivery date has no window to count: those are almost
// always parcels that never arrived (refused, lost, wrong address — checked
// 2026-12-07 against Amphora and the carriers), so the portal sends the
// customer to support and a person decides. It never guesses a date.
//
// Pure: no I/O, `now` is a parameter.

export const RETURN_WINDOW_DAYS = 15;

/** A campaign: orders placed on [orderedFrom, orderedTo] (Madrid dates,
 *  inclusive) may be returned until the end of `returnsUntil` (Madrid). */
export type ReturnCampaign = { id: string; orderedFrom: string; orderedTo: string; returnsUntil: string };

export const RETURN_CAMPAIGNS: readonly ReturnCampaign[] = [
  // Published refund policy: "Orders placed between 18 November and
  // 2 December 2026 can be returned or exchanged until 10 January 2027."
  { id: "black-friday-2026", orderedFrom: "2026-11-18", orderedTo: "2026-12-02", returnsUntil: "2027-01-10" },
];

/** One fulfillment as the window needs it (Shopify GraphQL `Fulfillment`). */
export type FulfillmentDelivery = { status: string; deliveredAt: string | null };

export type WindowVerdict =
  | { kind: "open"; deadline: Date }
  | { kind: "closed"; deadline: Date }
  /** No delivery date to count from: the customer is sent to support. */
  | { kind: "no-delivery-date" };

const MADRID = "Europe/Madrid";
const ymdFormat = new Intl.DateTimeFormat("en-CA", { timeZone: MADRID, year: "numeric", month: "2-digit", day: "2-digit" });

/** The Madrid calendar date (YYYY-MM-DD) of an instant. */
export function madridDate(instant: Date): string {
  return ymdFormat.format(instant);
}

/** YYYY-MM-DD plus `days` calendar days. */
function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The instant Madrid's calendar day `ymd` begins (00:00 Madrid). */
export function madridMidnight(ymd: string): Date {
  const utcMidnight = new Date(`${ymd}T00:00:00Z`).getTime();
  // Madrid is UTC+1 or UTC+2: try both offsets, keep the one that lands on
  // 00:00 of `ymd` in Madrid.
  for (const hours of [1, 2]) {
    const candidate = new Date(utcMidnight - hours * 3_600_000);
    if (madridDate(candidate) === ymd && madridDate(new Date(candidate.getTime() - 1)) !== ymd) return candidate;
  }
  throw new Error(`madridMidnight: no Madrid midnight found for ${ymd}`);
}

/** The first instant AFTER Madrid's calendar day `ymd` (its exclusive end). */
function endOfMadridDay(ymd: string): Date {
  return madridMidnight(addDays(ymd, 1));
}

/**
 * The day the customer received the order: the LATEST delivery date among its
 * live fulfillments, and only when every one of them was delivered (the order
 * was received when its last parcel arrived). Cancelled fulfillments never
 * shipped and are ignored. Null when there is no date to count from.
 */
export function receivedOn(fulfillments: readonly FulfillmentDelivery[]): Date | null {
  const live = fulfillments.filter((f) => f.status !== "CANCELLED");
  if (live.length === 0 || live.some((f) => !f.deliveredAt)) return null;
  return new Date(Math.max(...live.map((f) => new Date(f.deliveredAt as string).getTime())));
}

/** The latest campaign deadline that covers an order placed at `orderedAt`, if any. */
function campaignDeadline(orderedAt: Date, campaigns: readonly ReturnCampaign[]): Date | null {
  const placed = madridDate(orderedAt);
  const ends = campaigns
    .filter((c) => placed >= c.orderedFrom && placed <= c.orderedTo)
    .map((c) => endOfMadridDay(c.returnsUntil).getTime());
  return ends.length ? new Date(Math.max(...ends)) : null;
}

/**
 * Whether the order can still be returned at `now`. The deadline is EXCLUSIVE:
 * the first instant the customer can no longer start a return (00:00 Madrid on
 * the 16th day after reception, or the day after a campaign's last day).
 */
export function returnWindow(
  order: { orderedAt: Date; fulfillments: readonly FulfillmentDelivery[]; extendedUntil?: string | null },
  now: Date,
  campaigns: readonly ReturnCampaign[] = RETURN_CAMPAIGNS
): WindowVerdict {
  // A person's extension (drizzle/0038, `returns_until`): the order may be
  // returned through that Madrid day. It is a decision about THIS order, so it
  // stands even with no delivery date to count from.
  const extension = order.extendedUntil ? endOfMadridDay(order.extendedUntil) : null;
  const received = receivedOn(order.fulfillments);
  const candidates: Date[] = extension ? [extension] : [];
  if (received) {
    candidates.push(endOfMadridDay(addDays(madridDate(received), RETURN_WINDOW_DAYS)));
    const campaign = campaignDeadline(order.orderedAt, campaigns);
    if (campaign) candidates.push(campaign);
  }
  if (candidates.length === 0) return { kind: "no-delivery-date" };
  const deadline = new Date(Math.max(...candidates.map((d) => d.getTime())));
  return now < deadline ? { kind: "open", deadline } : { kind: "closed", deadline };
}
