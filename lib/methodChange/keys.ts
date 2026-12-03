// Change-method C4 / R2-3 / R2-5: the command keys of a change's effects.
// Every one carries the change id, and every row also names it in
// `shipment_effects.method_change_id` (drizzle/0025) — the column is the
// ownership; the key only keeps (shipment, kind, key) unique per change.
//
// NOT "use server". Pure.

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** amphora_approve: approve the PENDING return WITHOUT carrier data — Amphora arranges the collection. */
export const collectionApproveKey = (changeId: string) => `collection:${changeId}`;
/** amphora_pickup: open (or reply on) the order's ticket asking for the date. */
export const pickupKey = (changeId: string) => `pickup:${changeId}`;
/** notify: the pay link for a fee rise (R3-8 item 5). */
export const payLinkKey = (changeId: string) => `pay-link:${changeId}`;
/** notify: "we're arranging your collection" — after the approve, before a date exists. */
export const arrangingKey = (changeId: string) => `collection-arranging:${changeId}`;
/** notify: "your collection is booked for <date>" — inserted only by `method-change confirm` (R3-3). */
export const bookedKey = (changeId: string) => `collection-booked:${changeId}`;

export type ChangeNotifyTemplate = "pay-link" | "collection-arranging" | "collection-booked";
export const CHANGE_NOTIFY_TEMPLATES: readonly ChangeNotifyTemplate[] = ["pay-link", "collection-arranging", "collection-booked"];

const CHANGE_KEY = new RegExp(`^(pay-link|collection-arranging|collection-booked|collection|pickup):(${UUID})$`, "i");

/** A change effect's key, read back as (what, which change); null when it is not one. */
export function changeKey(commandKey: string): { what: ChangeNotifyTemplate | "collection" | "pickup"; changeId: string } | null {
  const m = CHANGE_KEY.exec(commandKey);
  return m ? { what: m[1].toLowerCase() as ChangeNotifyTemplate | "collection" | "pickup", changeId: m[2].toLowerCase() } : null;
}
