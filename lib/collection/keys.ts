// cm-plan N1: the command keys of a collection request's effects. The request
// owns them by `shipment_effects.collection_request_id` (drizzle/0027) — the
// column is the ownership; the key only keeps (registration, key) unique.
//
// NOT "use server". Pure.
import { sql, type SQL } from "drizzle-orm";

/** amphora_pickup: ask Amphora, on the order's ticket, for the collection date. */
export function askKey(requestId: string): string;
export function askKey(requestId: SQL): SQL;
export function askKey(requestId: string | SQL): string | SQL {
  return typeof requestId === "string" ? `collection-ask:${requestId}` : sql`'collection-ask:' || ${requestId}::text`;
}

/** The parcel's one logical "your collection is booked" notice (R3-b): the 0020 milestone key, never reused. */
export const COLLECTION_NOTICE_KEY = "milestone:collection";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ASK = new RegExp(`^collection-ask:(${UUID})$`, "i");

/** The request an ask key names, or null. */
export const askRequestOf = (commandKey: string): string | null => ASK.exec(commandKey)?.[1]?.toLowerCase() ?? null;
