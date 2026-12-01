// What each lane does to the outside world, in order (F4-1 breakdown B1).
//
// The effect rows written at intent ARE the plan: the lifecycle reads which
// effects its shipment has and runs them in this order. Nothing about a lane is
// re-derived later from the order's address or an env flag — the decision made
// at intent is data (foundations rule 4).
//
// Effects that may or may not happen are NOT planned here; the run creates them
// when it decides to (a SELF reminder only if no tracking arrived, an approval
// per verified tracking attempt) — otherwise an effect that was never needed
// would look unfinished forever.
import type { EffectKind } from "./effects";

export type LaneMethod = "CORREOS" | "AMPHORA" | "SELF";
/** Every lane, exactly as return_shipments' `method` CHECK lists them (drizzle/0017). */
export const LANE_METHODS: readonly LaneMethod[] = ["CORREOS", "AMPHORA", "SELF"];
export type PlannedEffect = { kind: EffectKind; commandKey: string };

/** The approval of a domestic Correos parcel's Amphora pre-registration. */
export const DOMESTIC_APPROVAL_KEY = "domestic";

export function plannedEffects(method: LaneMethod, opts: { domesticPreregister: boolean }): PlannedEffect[] {
  const confirm: PlannedEffect = { kind: "shopify_return", commandKey: "" };
  switch (method) {
    case "CORREOS":
      return [
        confirm,
        { kind: "correos_label", commandKey: "" },
        { kind: "notify", commandKey: "label" },
        ...(opts.domesticPreregister
          ? [
              { kind: "amphora_create", commandKey: "" } as PlannedEffect,
              { kind: "amphora_approve", commandKey: DOMESTIC_APPROVAL_KEY } as PlannedEffect,
            ]
          : []),
      ];
    case "AMPHORA":
      return [confirm, { kind: "amphora_create", commandKey: "" }, { kind: "notify", commandKey: "collection" }];
    case "SELF":
      return [confirm, { kind: "amphora_create", commandKey: "" }, { kind: "notify", commandKey: "instructions" }];
  }
}

/** SELF nudges (R4; same cadence the sweep used, lib/selfReturnNudges.ts). */
export const SELF_REMINDER_AFTER = "3d";
export const SELF_ALERT_AFTER_REMINDER = "7d";
