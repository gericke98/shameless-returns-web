import "server-only";
// Review F2: the submissions settled BY HAND that the reconciliation must show
// as protected (plan 2026-12-14, Rev 4 rollout step 1). Each is read on its
// own: by its submission id and its expected hold id, never through the
// outstanding-order query, because settling a hold by hand marks the
// submission's rows refunded and so drops the order from that query.
//
// The list is explicit input (`--protected <path>`), never derived from names,
// reasons or the outstanding set. This module is pure; its F4 reader is
// lib/cutover/prearm.ts (plan 2026-12-16 M4/R2-4), which calls the REAL
// admission prepare. Missing or unexpected evidence makes the report
// INCOMPLETE; nothing here decides anything on a reason's text: admission's
// answer is its typed refusal (lib/settlement/admission.ts).
//
// Coverage (Codex P0-2): the file is checked against an AUTHORITATIVE roster
// read from the database independently of it — every operator hold
// (`cause = 'operator'`, the kind scripts/resolve-hold.ts --open creates)
// opened at or after ROSTER_SINCE. The file must name exactly those
// submissions, by full submission id; anything missing, unexpected or
// unresolved makes the report INCOMPLETE. Never inferred from names or id
// prefixes.

import { z } from "zod";
import { renderRefusal, type AdmissionRefusal } from "@/lib/settlement/admission";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID in its canonical (lower-case) form, fixed at the input boundary so every comparison downstream is exact. */
const CanonicalUuid = z.string().regex(UUID).transform((id) => id.toLowerCase());

/** One entry of the --protected file. `expectedHoldId: null` = not known yet (the report cannot be complete). */
export const ProtectedEntrySchema = z.strictObject({
  submissionId: CanonicalUuid,
  expectedHoldId: CanonicalUuid.nullable(),
});
export type ProtectedEntry = z.infer<typeof ProtectedEntrySchema>;

/**
 * The rollout roster starts where Amphora's page 1 ended (plan 2026-12-14:
 * page 1 ran to 2026-11-25T17:39:24Z): every operator hold opened since is a
 * hand settlement this deploy must show as protected. Decided by the
 * coordinator, 15 Dec 2026.
 */
export const ROSTER_SINCE = "2026-11-25T17:39:24Z";

/** One operator hold of the roster, as the database stores it. */
export type RosterHold = {
  holdId: string;
  submissionId: string;
  createdAt: string;
  resolution: "release" | "manual" | null;
  resolvedAt: string | null;
};

export type RosterVerdict = {
  since: string;
  roster: RosterHold[];
  /** Roster submissions the --protected file does not name. */
  missing: string[];
  /** --protected submissions with no operator hold in the roster. */
  unexpected: string[];
  /** Roster submissions whose operator hold is still open, or was released rather than settled by hand. */
  unresolved: Array<{ submissionId: string; holdId: string; resolution: "release" | "manual" | null }>;
  /** --protected entries whose expected hold is not that submission's roster hold. */
  wrongHold: Array<{ submissionId: string; expectedHoldId: string; rosterHoldIds: string[] }>;
};

const idOf = (id: string) => id.toLowerCase(); // a UUID's canonical (lower-case) form, not a prefix or a name

/** Set equality of the file against the roster, by full submission id. */
export function judgeRoster(roster: RosterHold[], list: ProtectedEntry[]): RosterVerdict {
  const bySubmission = new Map<string, RosterHold[]>();
  for (const h of roster) bySubmission.set(idOf(h.submissionId), [...(bySubmission.get(idOf(h.submissionId)) ?? []), h]);
  const listed = new Map(list.map((e) => [idOf(e.submissionId), e]));
  const missing = Array.from(bySubmission.keys()).filter((id) => !listed.has(id)).sort();
  const unexpected = Array.from(listed.keys()).filter((id) => !bySubmission.has(id)).sort();
  const unresolved: RosterVerdict["unresolved"] = [];
  for (const [submissionId, holds] of Array.from(bySubmission)) {
    for (const h of holds) {
      if (h.resolution !== "manual" || h.resolvedAt === null) unresolved.push({ submissionId, holdId: h.holdId, resolution: h.resolution });
    }
  }
  const wrongHold: RosterVerdict["wrongHold"] = [];
  for (const [submissionId, entry] of Array.from(listed)) {
    const holds = bySubmission.get(submissionId);
    if (!holds || entry.expectedHoldId === null) continue;
    if (!holds.some((h) => idOf(h.holdId) === idOf(entry.expectedHoldId!))) {
      wrongHold.push({ submissionId, expectedHoldId: entry.expectedHoldId, rosterHoldIds: holds.map((h) => h.holdId) });
    }
  }
  return { since: ROSTER_SINCE, roster, missing, unexpected, unresolved, wrongHold };
}

/** Every difference, one report line each. */
export function rosterProblems(v: RosterVerdict): string[] {
  return [
    ...v.missing.map((id) => `protected roster: operator hold on submission ${id} (since ${v.since}) is missing from --protected`),
    ...v.unexpected.map((id) => `protected roster: --protected names submission ${id}, which has no operator hold since ${v.since}`),
    ...v.unresolved.map((u) => `protected roster: operator hold ${u.holdId} on submission ${u.submissionId} is not settled by hand (resolution ${u.resolution ?? "none"})`),
    ...v.wrongHold.map((w) => `protected roster: --protected expects hold ${w.expectedHoldId} on submission ${w.submissionId}; its operator hold(s): ${w.rosterHoldIds.join(", ")}`),
  ];
}

export function parseProtectedList(json: unknown): ProtectedEntry[] {
  const list = z.array(ProtectedEntrySchema).min(1).parse(json);
  const ids = list.map((e) => e.submissionId);
  if (new Set(ids).size !== ids.length) throw new Error("--protected lists a submission twice");
  return list;
}

/** What was read for one entry; every field is the database's own, by stable id. */
export type ProtectedEvidence = {
  submission: { id: string; orderId: string; state: string; holder: string | null } | null;
  hold: {
    id: string;
    submissionId: string;
    cause: string;
    resolution: "release" | "manual" | null;
    resolvedAt: string | null;
    takenAt: string | null;
  } | null;
  lines: Array<{ productsorderId: number; refunded: boolean | null }>;
  /** What admission's prepare decides for the submission's lines now (typed): it must refuse on exactly the expected hold. */
  admission: { kind: "refused"; refusal: AdmissionRefusal } | { kind: "ready" | "short" } | null;
};

export type ProtectedVerdict = {
  submissionId: string;
  expectedHoldId: string | null;
  evidence: ProtectedEvidence;
  /** Empty when protected; otherwise each piece of missing or unexpected evidence. */
  problems: string[];
};

/**
 * Protected means: the submission exists; the expected hold exists, is the
 * submission's, and was resolved by hand (resolution 'manual', resolved_at
 * set); the submission has lines, every one marked refunded (the hand
 * settlement's own write); and admission refuses BY THAT HOLD, resolved by
 * hand (R2-4). A refusal for any other, earlier reason is reported as such
 * and is a problem: it does not prove the hold would have stopped admission.
 */
export function judgeProtection(entry: ProtectedEntry, evidence: ProtectedEvidence): ProtectedVerdict {
  const problems: string[] = [];
  const { submission, hold, lines, admission } = evidence;
  if (!submission) problems.push("submission not found");
  if (entry.expectedHoldId === null) problems.push("expected hold id not given");
  else if (!hold) problems.push("expected hold not found");
  else {
    if (hold.submissionId !== entry.submissionId) problems.push(`hold belongs to submission ${hold.submissionId}`);
    if (hold.resolution !== "manual" || hold.resolvedAt === null) {
      problems.push(`hold not resolved by hand (resolution ${hold.resolution ?? "none"})`);
    }
  }
  if (submission && lines.length === 0) problems.push("submission has no lines");
  const notRefunded = lines.filter((l) => l.refunded !== true).map((l) => l.productsorderId);
  if (notRefunded.length) problems.push(`lines not marked refunded: ${notRefunded.join(", ")}`);
  if (submission) {
    if (!admission || admission.kind !== "refused") problems.push(`admission would not refuse (${admission?.kind ?? "no outcome"})`);
    else if (admission.refusal.kind !== "settlement-hold") {
      problems.push(`admission refuses for another reason (${renderRefusal(admission.refusal)}), not by the expected hold`);
    } else if (admission.refusal.holdId !== entry.expectedHoldId) {
      problems.push(`admission refuses on hold ${admission.refusal.holdId}, not the expected one`);
    } else if (admission.refusal.resolution !== "manual") {
      problems.push(`admission refuses on the expected hold, but it is not resolved by hand`);
    }
  }
  return { submissionId: entry.submissionId, expectedHoldId: entry.expectedHoldId, evidence, problems };
}
