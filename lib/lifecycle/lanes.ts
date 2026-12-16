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
import { sql, type SQL } from "drizzle-orm";
import type { EffectKind, EffectResult, EffectState } from "./effects";

export type LaneMethod = "CORREOS" | "AMPHORA" | "SELF";
/** Every lane, exactly as return_shipments' `method` CHECK lists them (drizzle/0017). */
export const LANE_METHODS: readonly LaneMethod[] = [
  /** A Correos label we issue (Spain). */
  "CORREOS",
  /** An Amphora collection. */
  "AMPHORA",
  /** The customer ships it themselves and gives us the tracking. */
  "SELF",
];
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

/**
 * SELF nudges (R4; same cadence the sweep used, lib/selfReturnNudges.ts), as
 * absolute deadlines counted from the submission's `processing_at` (T7 §4):
 * a restarted generation waits for the same moments, never a fresh 3 days.
 */
export const SELF_REMINDER_AFTER_DAYS = 3;
export const SELF_ALERT_AFTER_DAYS = 10;

/**
 * The run's start Hook token, one per generation (R1). It is ALSO the SELF
 * tracking hook (T7 §4): the run opens it with `const hook = createHook({ token })`
 * at its top level, and a producer resumes it.
 *
 * Producer contract (F4-2 tracking writer; lib/lifecycle/run.ts `wakeLifecycle`):
 *   1. lock the shipment row (`SELECT … FROM return_shipments WHERE id = $sh FOR
 *      UPDATE`), then insert/decide the tracking attempt, in ONE transaction —
 *      the SELF reminder's claim takes the same lock (T7 §1d), so the claim's
 *      commit is the send boundary: a reminder is either claimed before the
 *      attempt exists, or withheld;
 *   2. commit the attempt `verified`, THEN read the current generation, THEN
 *      `resumeHook(lifecycleToken(sub, g), { attemptId })`; `HookNotFoundError`
 *      is success (no run is alive; the next run reads Postgres).
 * A producer that dies between 2's commit and its resume is covered by
 * lifecycle recovery, which re-wakes a running SELF run from the data.
 */
export const lifecycleToken = (submissionId: string, generation: number) => `submission:${submissionId}:g${generation}`;
/** F4-2 §1: the start token of an unplanned effect's executor (workflows/effectDispatch.ts). */
export const effectToken = (effectId: string) => `effect:${effectId}`;

// ── what stops a lifecycle (T7 §2, round-2 N2) ─────────────────────────────

/**
 * Kinds whose PROVIDER refusal does not stop the lifecycle: a customer email
 * the provider refused does not undo the parcel (B11). Only a provider's "no"
 * (`rejected`, or an operator's `resolved` as rejected — "it did not happen") —
 * never OUR refusal (`refused`: a prerequisite failed, e.g. two label rows):
 * that always stops, so nothing downstream (an Amphora approval pinning a
 * carrier number) runs on an unresolved choice (N2).
 */
export const REFUSAL_CONTINUES: readonly EffectKind[] = ["notify"];

export type StopInput = {
  kind: EffectKind;
  /** Part of the lane's plan (`seq` set). */
  planned: boolean;
  state: EffectState;
  resolution: "confirmed" | "rejected" | "redispatch" | null;
};

/**
 * Whether this effect stops the lifecycle: it is `unknown` or `refused`, or a
 * provider/operator rejection of a kind not in REFUSAL_CONTINUES — and only if
 * it is planned or an `amphora_approve`. An unplanned reminder never stops
 * anything (its unknown/refusal is alerted where it happens).
 * `stopsLifecycleSql` is the same rule in SQL; tests/lifecycleStops.test.ts
 * proves they agree over every (kind × planned × state × resolution).
 */
export function stopsLifecycle(e: StopInput): boolean {
  if (!e.planned && e.kind !== "amphora_approve") return false;
  if (e.state === "unknown" || e.state === "refused") return true;
  const rejected = e.state === "rejected" || (e.state === "resolved" && e.resolution === "rejected");
  return rejected && !REFUSAL_CONTINUES.includes(e.kind);
}

/** `stopsLifecycle` over a `shipment_effects` alias. */
export function stopsLifecycleSql(e: SQL): SQL {
  const continues = sql.raw(REFUSAL_CONTINUES.map((k) => `'${k}'`).join(", "));
  return sql`((${e}.seq IS NOT NULL OR ${e}.kind = 'amphora_approve')
     AND (${e}.state IN ('unknown', 'refused')
          OR ((${e}.state = 'rejected' OR (${e}.state = 'resolved' AND ${e}.resolution IS NOT DISTINCT FROM 'rejected'))
              AND ${e}.kind NOT IN (${continues}))))`;
}

/** `stopsLifecycle` for what the engine answered the run. */
export function resultStops(kind: EffectKind, planned: boolean, result: EffectResult): boolean {
  switch (result.status) {
    case "confirmed":
      return false;
    case "superseded":
      // §8 / R8: terminal and non-blocking — never to be sent, never a stop.
      return false;
    case "unknown":
      return stopsLifecycle({ kind, planned, state: "unknown", resolution: null });
    case "withheld":
      return stopsLifecycle({ kind, planned, state: "refused", resolution: null });
    case "waiting":
      // Q3: its prerequisite is another effect's or an operator's data; the
      // writer of that data wakes it. The run stops here, nothing is refused.
      return true;
    case "dispatched":
      // R2-5: sent and accepted, its confirmation awaits a later read (an
      // unplanned stock-hold release); or (B4, D6-A) a re-entry whose provider
      // read was incomplete — nothing decided. The run stops here; recovery
      // re-enters it (never a re-send).
      return true;
    case "rejected":
      return stopsLifecycle({
        kind,
        planned,
        state: result.state,
        resolution: result.state === "resolved" ? "rejected" : null,
      });
  }
}
