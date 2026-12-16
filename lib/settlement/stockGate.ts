// Does Amphora cover a replacement? (FX §#2 D2, §#1, §#4 (d), A1.) One
// judgement over one read, at the three places a promise is made or kept:
//   - accept time (`lineCoverage` at save, `acceptCoverage` at submit) — `earlier` is ALL
//     open demand of accepted submissions;
//   - settlement (admission, and before every fresh orderCreate):
//     `exchangeCoverage` — `earlier` is the demand accepted at or before this
//     submission.
//
// Demand is the frozen replacement lines; `earlier` is the open demand of
// submissions accepted at or before this one, itself excluded — a later
// submission can never take an earlier one's unit, and equal stamps count
// both ways (no tie-breaker).
//
// NOT "use server".
import { readAvailable } from "@/lib/server/amphoraStock";
import { variantGid } from "@/lib/shopifyIds";
import { assess, type Assessment, type DemandLine } from "@/lib/stockCoverage";
import { earlierExchangeDemand, linesHeldAtAmphora, linesReturnedForOp, openExchangeDemand } from "./ledger";
import type { Budget } from "@/lib/budget";

/** A replacement line of THIS submission: its row identifies its own Amphora hold (R2-4). */
export type SubmissionDemandLine = DemandLine & { productsorderId: number };

export async function exchangeCoverage(
  submissionId: string,
  lines: readonly SubmissionDemandLine[],
  /** F4-3 R2-9: the caller's Budget for the stock read. */
  budget?: Budget,
  /** P2-6: the replacement order being sent (send time); null at admission. */
  opId: string | null = null
): Promise<Assessment> {
  // R2-4: a line its own reserved hold keeps at Amphora is covered by
  // definition — its unit already left `available`. Only the rest is read.
  const held = await linesHeldAtAmphora(submissionId, lines.map((l) => l.productsorderId));
  const unheld = lines.filter((l) => !held.has(l.productsorderId));
  if (unheld.length === 0) return { kind: "covered" };
  // P2-6: a line whose own hold this order's admission released gets its own
  // returned unit — checked against `available` alone, ahead of any earlier
  // unheld promise; the other lines see it as an earlier promise.
  const own = opId ? await linesReturnedForOp(submissionId, unheld.map((l) => l.productsorderId), opId) : new Set<number>();
  const mine = unheld.filter((l) => own.has(l.productsorderId));
  const basket = unheld.filter((l) => !own.has(l.productsorderId));
  // D2 is decided in SQL against this submission's own stored accepted_at
  // (ledger.earlierExchangeDemand). drizzle/0014 makes it total; a missing one
  // is not "earliest".
  const earlier = await earlierExchangeDemand(submissionId);
  if (!earlier) return { kind: "unreadable", failure: { kind: "no-accepted-at", submissionId } };
  const read = await readAvailable(
    unheld.map((l) => l.variantGid),
    earlier.map((e) => e.variantGid),
    budget
  );
  const first = mine.length ? assess(read, mine.map(demandLine), []) : ({ kind: "covered" } as const);
  if (first.kind === "unreadable" || basket.length === 0) return first;
  const rest = assess(read, basket.map(demandLine), [...earlier.map(demandLine), ...mine.map(demandLine)]);
  if (rest.kind === "unreadable") return rest;
  if (first.kind === "short" || rest.kind === "short") {
    return { kind: "short", short: [...(first.kind === "short" ? first.short : []), ...(rest.kind === "short" ? rest.short : [])] };
  }
  return { kind: "covered" };
}

/**
 * Accept time, at submit (§#1): the customer's whole basket — the exchange
 * lines of the agreement about to be saved — against Amphora, net of every
 * open promise already accepted. The basket belongs to no accepted submission
 * yet, so it is never part of that demand.
 */
export async function acceptCoverage(
  basket: readonly DemandLine[],
  /**
   * A preview's simulation only (Codex P1): the demand of would-be legacy
   * submissions the simulated run accepted before this one, which the ledger
   * does not hold. Armed callers pass nothing.
   */
  simulatedEarlier: readonly DemandLine[] = []
): Promise<Assessment> {
  const earlier = [...(await openExchangeDemand()).map(demandLine), ...simulatedEarlier];
  const read = await readAvailable(
    basket.map((l) => l.variantGid),
    earlier.map((e) => e.variantGid)
  );
  return assess(read, basket, earlier);
}

/**
 * Accept time, at line save (§#1): one line, plus the order's other
 * unconfirmed exchange lines that ask for the SAME SKU (their SKUs are read
 * with it), net of every open promise already accepted. Siblings on other
 * SKUs cannot change this line's answer.
 */
export async function lineCoverage(line: DemandLine, siblings: readonly DemandLine[]): Promise<Assessment> {
  const earlier = await openExchangeDemand();
  const read = await readAvailable(
    [line.variantGid],
    [...siblings.map((l) => l.variantGid), ...earlier.map((e) => e.variantGid)]
  );
  if (!read.ok) return { kind: "unreadable", failure: read.failure };
  const skuOf = (gid: string) => read.skuOf.get(variantGid(gid) ?? "");
  const sku = skuOf(line.variantGid);
  const basket = [line, ...siblings.filter((l) => skuOf(l.variantGid) === sku)];
  return assess(read, basket, earlier.map(demandLine));
}

const demandLine = (e: { variantGid: string; quantity: number }): DemandLine => ({
  variantGid: e.variantGid,
  quantity: e.quantity,
});
