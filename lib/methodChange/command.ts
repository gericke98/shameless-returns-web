import "server-only";
// Change-method C6 + R3-8 item 4: a method-change command as its caller polls
// it — the immutable request it was decided on, its state, whether anything
// will still change it, and the state of each effect the command OWNS.
//
// An effect is the command's by `shipment_effects.method_change_id` (drizzle/
// 0025), or its collection request's by `collection_request_id` (drizzle/0027,
// cm-plan N1: the request names the change) — ownership as data, rule 4 — and
// is named by its kind and command key, never by position or text:
//
//   approve          amphora_approve  collection:<id>          Amphora arranges the collection
//   ticket           amphora_pickup   collection-ask:<request>  the date asked on the order's ticket
//   payLinkNotify    notify           pay-link:<id>            the customer's emails ...
//   arrangingNotify  notify           collection-arranging:<id>
//   bookedNotify     notify           milestone:collection     the parcel's one booked notice (after `confirm`)
//
// ids and money only: no customer email, name or address, and no provider
// text (`last_error` stays for operators).
//
// NOT "use server". Read-only.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { EffectState } from "@/lib/lifecycle/effects";
import { COLLECTION_NOTICE_KEY } from "@/lib/collection/keys";
import { arrangingKey, collectionApproveKey, payLinkKey } from "./keys";
import { readChange, viewOf, type MethodChangeView } from "./request";
import { isChangeFailed } from "./states";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export const CHANGE_EFFECTS = [
  /** amphora_approve `collection:<id>`: approve the PENDING Amphora return without carrier data, so Amphora arranges the collection. */
  "approve",
  /** amphora_pickup `collection-ask:<request id>`: the change's collection request asks the pickup date on the Amphora order's ticket (after the approve). */
  "ticket",
  /** notify `pay-link:<id>`: email the customer the pay link. */
  "payLinkNotify",
  /** notify `collection-arranging:<id>`: email the customer "we're arranging your collection" (after the approve). */
  "arrangingNotify",
  /** notify `milestone:collection` of the change's collection request: the parcel's one "your collection is booked for <date>" email (sent only after `confirm`). */
  "bookedNotify",
] as const;
export type ChangeEffect = (typeof CHANGE_EFFECTS)[number];

/** drizzle/0017 `shipment_effects.resolution`: an operator's resolve-effect verdict. */
export const EFFECT_RESOLUTIONS = [
  /** An operator recorded that it happened. */
  "confirmed",
  /** An operator recorded that it did not and will not happen. */
  "rejected",
  /** An operator sent it to be tried again. */
  "redispatch",
] as const;
export type EffectResolution = (typeof EFFECT_RESOLUTIONS)[number];

export type ChangeEffectView = { state: EffectState; resolution: EffectResolution | null } | null;

export type CommandView = MethodChangeView & {
  effects: Record<ChangeEffect, ChangeEffectView>;
  /** An owned effect's outcome is unknown: an operator decides it (`resolve-effect`). */
  effectUnknown: boolean;
  /** A failed change: which of its effects said a definitive "no". */
  error: { failedEffects: ChangeEffect[] } | null;
};

/** Each named effect's (kind, command key) for this change. */
function owned(changeId: string): Record<ChangeEffect, { kind: string; key: string | null; via: "change" | "request" }> {
  return {
    approve: { kind: "amphora_approve", key: collectionApproveKey(changeId), via: "change" },
    ticket: { kind: "amphora_pickup", key: null, via: "request" },
    payLinkNotify: { kind: "notify", key: payLinkKey(changeId), via: "change" },
    arrangingNotify: { kind: "notify", key: arrangingKey(changeId), via: "change" },
    bookedNotify: { kind: "notify", key: COLLECTION_NOTICE_KEY, via: "request" },
  };
}

const definitiveNo = (e: ChangeEffectView) =>
  e !== null && (e.state === "rejected" || e.state === "refused" || (e.state === "resolved" && e.resolution === "rejected"));

/** The command, or null when no command has that id. */
export async function readCommand(changeId: string): Promise<CommandView | null> {
  const row = await readChange(changeId);
  if (!row) return null;
  const rows = rowsOf(
    await readQuery(sql`
      SELECT e.kind, e.command_key, e.state, e.resolution, 'change' AS via
        FROM shipment_effects e
       WHERE e.method_change_id = ${changeId}::uuid
      UNION ALL
      SELECT e.kind, e.command_key, e.state, e.resolution, 'request' AS via
        FROM collection_requests c JOIN shipment_effects e ON e.collection_request_id = c.id
       WHERE c.method_change_id = ${changeId}::uuid`)
  );
  const names = owned(String(row.id));
  const effects = {} as Record<ChangeEffect, ChangeEffectView>;
  for (const name of CHANGE_EFFECTS) {
    const n = names[name];
    const e = rows.find((r) => r.via === n.via && r.kind === n.kind && (n.key === null || r.command_key === n.key));
    effects[name] = e ? { state: String(e.state) as EffectState, resolution: (e.resolution ?? null) as EffectResolution | null } : null;
  }
  const view = viewOf(row);
  const failed = isChangeFailed(view.state);
  return {
    ...view,
    effects,
    effectUnknown: CHANGE_EFFECTS.some((n) => effects[n]?.state === "unknown"),
    // Only the approve and the ticket can fail a change (lib/methodChange/outcomes.ts changeFailure).
    error: failed ? { failedEffects: (["approve", "ticket"] as const).filter((n) => definitiveNo(effects[n])) } : null,
  };
}
