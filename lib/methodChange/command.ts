import "server-only";
// Change-method C6 + R3-8 item 4: a method-change command as its caller polls
// it — the immutable request it was decided on, its state, whether anything
// will still change it, and the state of each effect the command OWNS.
//
// An effect is the command's by `shipment_effects.method_change_id` (drizzle/
// 0025, ownership as data — rule 4) and is named by its command key
// (keys.ts), never by position or text:
//
//   approve          amphora_approve  collection:<id>   Amphora arranges the collection
//   ticket           amphora_pickup   pickup:<id>       the date asked on the order's ticket
//   payLinkNotify    notify           pay-link:<id>     the customer's emails ...
//   arrangingNotify  notify           collection-arranging:<id>
//   bookedNotify     notify           collection-booked:<id>   (only after `confirm`)
//
// ids and money only: no customer email, name or address, and no provider
// text (`last_error` stays for operators).
//
// NOT "use server". Read-only.
import { sql } from "drizzle-orm";
import { readQuery } from "@/db/drizzle";
import type { EffectState } from "@/lib/lifecycle/effects";
import { arrangingKey, bookedKey, collectionApproveKey, payLinkKey, pickupKey } from "./keys";
import { readChange, viewOf, type MethodChangeView } from "./request";
import { isChangeFailed } from "./states";

const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export const CHANGE_EFFECTS = [
  /** amphora_approve `collection:<id>`: approve the PENDING Amphora return without carrier data, so Amphora arranges the collection. */
  "approve",
  /** amphora_pickup `pickup:<id>`: ask the pickup date on the Amphora order's ticket (after the approve). */
  "ticket",
  /** notify `pay-link:<id>`: email the customer the pay link. */
  "payLinkNotify",
  /** notify `collection-arranging:<id>`: email the customer "we're arranging your collection" (after the approve). */
  "arrangingNotify",
  /** notify `collection-booked:<id>`: email the customer "your collection is booked for <date>" (only after `confirm`). */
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
function owned(changeId: string): Record<ChangeEffect, { kind: string; key: string }> {
  return {
    approve: { kind: "amphora_approve", key: collectionApproveKey(changeId) },
    ticket: { kind: "amphora_pickup", key: pickupKey(changeId) },
    payLinkNotify: { kind: "notify", key: payLinkKey(changeId) },
    arrangingNotify: { kind: "notify", key: arrangingKey(changeId) },
    bookedNotify: { kind: "notify", key: bookedKey(changeId) },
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
      SELECT e.kind, e.command_key, e.state, e.resolution
        FROM shipment_effects e
       WHERE e.method_change_id = ${changeId}::uuid`)
  );
  const names = owned(String(row.id));
  const effects = {} as Record<ChangeEffect, ChangeEffectView>;
  for (const name of CHANGE_EFFECTS) {
    const e = rows.find((r) => r.kind === names[name].kind && r.command_key === names[name].key);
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
