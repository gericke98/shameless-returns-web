// Codex code review 283822e K6: the SELF lane's customer notices, ONE typed
// set and ONE definition read by every rule about them:
//   - the method change's in-flight refusal (`self-notice-in-flight`,
//     lib/methodChange/eligibility.ts);
//   - the change's atomic supersession of the unsent ones (lib/methodChange/
//     commit.ts, in the commit statement);
//   - each notice's claim guard: it is sent only while the return is
//     self-shipped (lib/lifecycle/providers/notify.ts, steps.ts reminder).
//
// A notice's purpose is its notify template, which is the first component of
// its command key by the key grammar notify.ts `notifyKey` parses: a lane
// notice's key IS its template (`instructions`, `reminder`), an attempt
// notice's key is `<template>:<attempt id>` (`tracking-rejected:<id>`,
// `tracking-confirmed:<id>`). No other notify key starts with these names.
//
// (cm-plan K6 also names "tracking-in-use-to-customer": no such customer
// notice exists — `tracking-in-use:<attempt>` is an ops alert only.)
//
// NOT "use server". Imports nothing from the engine (no cycle).
import { sql, type SQL } from "drizzle-orm";

export const SELF_ONLY_NOTICES = ["instructions", "reminder", "tracking-rejected", "tracking-confirmed"] as const;
export type SelfOnlyNotice = (typeof SELF_ONLY_NOTICES)[number];

export const isSelfOnlyNotice = (template: string): template is SelfOnlyNotice => (SELF_ONLY_NOTICES as readonly string[]).includes(template);

const templates = sql.raw(SELF_ONLY_NOTICES.map((t) => `'${t}'`).join(", "));

/** Over a `shipment_effects` alias: the effect is one of the SELF-only notices. */
export const selfOnlyNotice = (e: SQL) => sql`(${e}.kind = 'notify' AND split_part(${e}.command_key, ':', 1) IN (${templates}))`;

/**
 * Over the claim's `sh` (the shipment row, locked after its submission): the
 * return is still self-shipped — the shipment's lane AND its submission's.
 * A committed method change switches both under the same locks.
 */
export const selfLaneHolds = sql`(sh.method = 'SELF'
  AND EXISTS (SELECT 1 FROM return_submissions sl_s
               WHERE sl_s.id = sh.submission_id AND sl_s.order_id = sh.order_id AND sl_s.return_method = 'SELF'))`;

export const SELF_LANE_REASON = "the return is no longer self-shipped";

/** The claim guard every SELF-only notice carries. */
export const selfNoticeClaimGuard = { holds: selfLaneHolds, reason: SELF_LANE_REASON };
