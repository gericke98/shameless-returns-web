import { NextResponse } from "next/server";
import { Budget } from "@/lib/budget";
import { refreshRegistrations } from "@/lib/parcels/refresh";
import { startParcelEffects } from "@/lib/lifecycle/dispatch";
import { getOrdersWithUnsettledReturns, getReturnStatusesByIds } from "@/db/queries";
import { decideAutoApprove, type GateLine } from "@/lib/autoApproveGate";
import { openInvestigation, receiptCoverage, registrationsByIds, storedFactsByIds } from "@/lib/parcels/receipt";
import { submissionForRow } from "@/lib/settlement/legacy";
import { systemTarget } from "@/lib/server/identity";
import { submissionOfRow } from "@/lib/settlement/ledger";
import { settleSubmission } from "@/lib/settlement/settle";
import { alertOps } from "@/lib/server/opsAlert";
import { verifyCronRequest } from "@/lib/server/cron";
import { describeError } from "@/lib/describeError";

/**
 * Settle the returns that are already sitting in the warehouse.
 *
 * Every return in this business is settled by hand today: a human opens the
 * dashboard, decides the return is fine, and clicks. For the overwhelming
 * majority they are confirming two facts — the goods came back, and we have not
 * already paid — and both are readable. This job reads them.
 *
 * DRY BY DEFAULT. `AUTO_APPROVE_ENABLED` must be set to "true" before a single
 * euro moves, so deploying this route does nothing until someone deliberately
 * arms it.
 */
// 300 gives the run room; it is no longer what keeps a payout from happening
// twice. Every external effect is an operation in the settlement ledger,
// claimed and dispatched through conditional UPDATEs before Shopify is called
// (lib/settlement/), so a run killed mid-flight leaves a `dispatched` row that
// the recovery cron judges from Shopify's own evidence — never a second card.
export const maxDuration = 300;

/** The observation's share of the run (F4-3 §8 budgets the rest in T9). */
const OBSERVE_BUDGET_MS = 60_000;
export const dynamic = "force-dynamic";

/** Stop STARTING new settlements this long into the run, well inside
 *  `maxDuration`, so the response still gets sent. Anything admitted and not
 *  yet run is finished by /api/cron/settlement-recovery. */
const BUDGET_MS = 40_000;

/** Hold reason: this run's observation of the parcel was refused, so its stored count is not this run's. */
const OBSERVATION_REFUSED = "receipt:observation-refused";

/**
 * Read a non-negative integer from the environment.
 *
 * The empty string is checked BEFORE `Number()`, because `Number("")` is 0 and
 * `0 >= 0` passes — so a variable added in the Vercel dashboard and left blank
 * would silently mean "grace period: none", and a return marked RECEIVED sixty
 * seconds ago would settle. Blank is not a number; it is an absent value, and
 * an absent value takes the default.
 */
function intEnv(name: string, fallback: number): number {
  const value = (process.env[name] ?? "").trim();
  if (value === "") return fallback;
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

export async function GET(req: Request) {
  if (!verifyCronRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  // Armed only by an explicit env var. An operator who deploys and forgets gets
  // a report, not a hundred payouts.
  const dry =
    url.searchParams.get("dry") === "1" || process.env.AUTO_APPROVE_ENABLED !== "true";
  const cap = intEnv("AUTO_APPROVE_MAX_PER_RUN", 25);
  const graceDays = intEnv("AUTO_APPROVE_GRACE_DAYS", 2);

  const orders = await getOrdersWithUnsettledReturns();
  const pendingOf = (o: any) => o.products.filter((p: any) => p.confirmed === true && !p.refunded);
  const pendingIds = orders.flatMap((o: any) => pendingOf(o).map((p: any) => Number(p.id)));

  // F4-4a: the goods are decided per PARCEL. Each pending row's live parcel,
  // and each parcel's OWN Amphora record read by its stored id — never a
  // record found by order (a record no registration stores is no evidence).
  const parcelOf = new Map((await receiptCoverage(pendingIds)).map((c) => [c.productsorderId, c.registrationId]));
  const parcels = await registrationsByIds(
    Array.from(new Set(Array.from(parcelOf.values()).filter((r): r is string => r !== null)))
  );
  // The observer write (armed runs only: a dry run writes nothing — it
  // decides from what amphora-sync last stored), through the one writer of a
  // parcel's facts (lib/parcels/refresh.ts, F4-3 §7 R1): each parcel's own
  // record, read by its stored id, and written only if no newer refresh landed.
  //
  // D6: the gate decides from the parcel's STORED facts, read back after that
  // write — never from the raw provider record, which the refresh may have
  // refused (a lower rank, FINISHED vs FINISHED_REJECTED). One source of truth.
  //
  // Codex verify 3: admission decides on the STORED count. A parcel whose
  // refresh was refused in this invocation (a newer refresh, a member joined,
  // Amphora unreadable: nothing was written) is not eligible in this
  // invocation — its lines are held with a typed reason and the next tick
  // observes it again. No retry here.
  const observationRefused = new Set<string>();
  /** D6: this run's read was a conflict or a status outside the rank — a human's first. */
  const factsDisputed = new Map<string, string>();
  if (!dry) {
    const ids = parcels.filter((p) => p.amphoraReturnId).map((p) => p.id);
    const observed = await refreshRegistrations(systemTarget("auto-approve"), ids, Budget.of(OBSERVE_BUDGET_MS));
    if (observed.length > 0 && observed.every((o) => o.kind === "unreadable")) {
      console.error("[auto-approve] could not read Amphora returns:", (observed[0] as any).error);
      return NextResponse.json({ error: "Amphora unreachable" }, { status: 502 });
    }
    await startParcelEffects(
      (orderId) => systemTarget(orderId, "auto-approve"),
      observed.flatMap((o) => (o.kind === "refreshed" ? [o] : []))
    );
    for (const o of observed) {
      if (o.kind === "refreshed") {
        if (o.decision.conflict) factsDisputed.set(o.registrationId, "receipt:facts-disputed:terminal_conflict");
        else if (o.decision.unranked) factsDisputed.set(o.registrationId, "receipt:facts-disputed:provider_status");
      } else if (o.kind !== "absent" && o.kind !== "not-refreshable") {
        observationRefused.add(o.registrationId);
        console.warn(`[auto-approve] parcel ${o.registrationId}: observation refused (${o.kind}) — held, observed again next run`);
      }
    }
  }
  const coverage = new Map((await receiptCoverage(pendingIds)).map((c) => [c.productsorderId, c]));
  const storedFacts = await storedFactsByIds(parcels.map((p) => p.id));
  const parcelById = new Map(parcels.map((p) => [p.id, p]));

  // One batched Shopify read for the whole run, not one per order.
  const allReturnIds = orders.flatMap((o: any) =>
    o.products.filter((p: any) => !p.refunded && p.return_id).map((p: any) => p.return_id)
  );
  let shopifyReturnStatus: Record<string, string | undefined>;
  try {
    shopifyReturnStatus = await getReturnStatusesByIds(allReturnIds);
  } catch (error: any) {
    // Without this we cannot tell paid from unpaid, and the whole point of the
    // job is not paying twice. Refuse the run.
    console.error("[auto-approve] could not read Shopify return statuses:", describeError(error));
    return NextResponse.json({ error: "Shopify unreachable" }, { status: 502 });
  }

  const held: Array<{ order: string; reason: string }> = [];
  /** Admitted, not yet paid: in flight, goods pending, or unresolved. */
  const unfinished: Array<{ order: string; row: number; status: string }> = [];
  let scanned = 0;
  let settledCount = 0;
  let capped = false;
  let budgetExhausted = false;
  const startedAt = Date.now();

  for (const order of orders as any[]) {
    if (settledCount >= cap) {
      capped = true;
      break;
    }
    if (Date.now() - startedAt >= BUDGET_MS) {
      budgetExhausted = true;
      break;
    }
    scanned += 1;

    // Named for the alert below: only a throw AFTER this flips may claim money
    // might have moved.
    let enteredSettle = false;
    const label = order.orderNumber ?? String(order.id);

    try {
      // One verdict per parcel: its pending rows, its own Amphora record.
      const byParcel = new Map<string | null, GateLine[]>();
      for (const p of pendingOf(order)) {
        const c = coverage.get(Number(p.id));
        const key = c?.registrationId ?? null;
        byParcel.set(key, [
          ...(byParcel.get(key) ?? []),
          {
            id: String(p.id),
            return_id: p.return_id ?? null,
            refunded: p.refunded ?? false,
            confirmed: p.confirmed ?? false,
            receipt: c && c.registrationId ? c.outcome : null,
          },
        ]);
      }
      const eligible: GateLine[] = [];
      for (const [registrationId, lines] of Array.from(byParcel)) {
        if (registrationId && observationRefused.has(registrationId)) {
          held.push({ order: label, reason: OBSERVATION_REFUSED });
          continue;
        }
        const disputed = registrationId ? factsDisputed.get(registrationId) : undefined;
        if (disputed) {
          held.push({ order: label, reason: disputed });
          continue;
        }
        const parcel = registrationId ? parcelById.get(registrationId) : undefined;
        const verdict = decideAutoApprove({
          lines,
          facts: parcel?.amphoraReturnId ? storedFacts.get(parcel.id) ?? null : null,
          shopifyReturnStatus,
          now: new Date(),
          graceDays,
        });
        if (!verdict.settle) {
          held.push({ order: label, reason: verdict.reason });
          // A hold a person must resolve is recorded, never silent (R3-6);
          // armed runs only — a dry run writes nothing.
          // The subject is always a real id (Codex F11): the parcel, or — for
          // rows in no parcel — each row itself, never a shared null.
          if (verdict.investigate && !dry) {
            const subjects = registrationId
              ? [{ orderId: String(order.id), registrationId, submissionId: null }]
              : lines.map((l) => ({ orderId: String(order.id), registrationId: null, submissionId: null, productsorderId: Number(l.id) }));
            for (const subject of subjects) {
              await openInvestigation(systemTarget("auto-approve"), subject, verdict.investigate, verdict.reason);
            }
          }
        } else eligible.push(...verdict.lines);
      }
      if (eligible.length === 0) continue;
      const verdict = { lines: eligible };

      // Group the eligible lines by the agreement they belong to: settlement
      // executes a SUBMISSION, never a row. Rows confirmed before submissions
      // existed get a legacy one recorded at admission (S2 plan, D1) — only
      // when armed: a dry run writes nothing.
      const bySubmission = new Map<string, number[]>();
      const lineIds = verdict.lines.map((line) => Number(line.id));
      if (lineIds.length > cap - settledCount) capped = true;
      for (const id of lineIds.slice(0, Math.max(0, cap - settledCount))) {
        if (dry) {
          const existing = await submissionOfRow(id);
          settledCount += 1;
          console.log(
            `[auto-approve] WOULD settle ${label} / row ${id} (${existing ? `submission ${existing}` : "legacy submission to record"})`
          );
          continue;
        }
        const found = await submissionForRow(systemTarget(String(order.id), "auto-approve"), id);
        if (!found.ok) {
          held.push({ order: label, reason: `held:${found.held}` });
          await alertNotSettled(label, `held:${found.held}`);
          continue;
        }
        bySubmission.set(found.submissionId, [...(bySubmission.get(found.submissionId) ?? []), id]);
      }

      for (const [submissionId, ids] of Array.from(bySubmission)) {
        if (Date.now() - startedAt >= BUDGET_MS) {
          budgetExhausted = true;
          break;
        }
        enteredSettle = true;
        const report = await settleSubmission(systemTarget("auto-approve"), submissionId, ids, {
          deadline: startedAt + BUDGET_MS,
        });
        for (const line of report.lines) {
          if (line.status.startsWith("held:")) {
            held.push({ order: label, reason: line.status });
            continue;
          }
          settledCount += 1;
          if (line.status !== "paid") {
            // In flight or unresolved: the ledger owns it now. Recovery
            // finishes what is in flight; an unresolved op already raised its
            // own durable alert.
            unfinished.push({ order: label, row: line.productsorderId, status: line.status });
          }
          console.log(`[auto-approve] ${label} / row ${line.productsorderId}: ${line.status}`);
        }
        const refused = report.lines.filter((l) => l.status.startsWith("held:"));
        if (refused.length) {
          await alertNotSettled(label, refused.map((l) => `row ${l.productsorderId}: ${l.status}`).join(", "));
        }
      }
    } catch (error: any) {
      // One bad order must not stop the sweep — the rest are still owed their
      // money.
      console.error(`[auto-approve] ${label} failed:`, describeError(error));
      held.push({ order: label, reason: "threw" });
      // Say only what is true. A throw BEFORE the first `settleSubmission`
      // cannot have moved a cent, and an alert that says otherwise sends
      // whoever is on call hunting a refund that never happened — this repo
      // has already done that once.
      await alertOps(
        enteredSettle
          ? `[returns] AUTO-APPROVE FAILED — order ${label}`
          : `[returns] AUTO-APPROVE HELD — order ${label}`,
        enteredSettle
          ? [
              `The daily auto-approve run threw while settling ${label}.`,
              `Every effect is an operation in the settlement ledger, so nothing is paid twice: anything dispatched is judged from Shopify's evidence by the recovery cron.`,
              `Check the order's settlement operations if this repeats.`,
              `Error: ${describeError(error)}`,
            ].join("\n")
          : [
              `The daily auto-approve run threw while EVALUATING ${label}, before any payout was attempted.`,
              `NO MONEY MOVED and nothing was written. The order is simply held for the next run.`,
              `Error: ${describeError(error)}`,
            ].join("\n")
      );
    }
  }

  // Name the held orders. A bare count tells whoever is on call that something
  // is waiting but not which customer — the delay this job exists to end.
  if (held.length) {
    console.warn(
      `[auto-approve] held ${held.length}: ` +
        held.map((h) => `${h.order} (${h.reason})`).join(", ")
    );
  }

  if (budgetExhausted) {
    console.warn(
      `[auto-approve] stopped at the ${BUDGET_MS}ms budget after ${scanned} orders; the rest wait for the next run.`
    );
  }

  return NextResponse.json({
    scanned,
    settled: settledCount,
    held,
    unfinished,
    capped,
    budgetExhausted,
    dry,
  });
}

/**
 * A REFUSAL is not a gate hold. The gate holds for ordinary reasons by the
 * hundred; reaching here means the gate said yes and admission (or Shopify)
 * refused, so a customer is owed money and only a human can unstick it.
 *
 * Says only what the state proves (S2 plan L8): an admission hold means THIS
 * run dispatched nothing — it proves nothing about earlier runs, which may
 * have paid a sibling effect (finding 11); a rejected effect did not happen,
 * but a sibling effect of the same line (its gift card, say) may already be
 * done — and stays done, never repeated.
 */
async function alertNotSettled(label: string, reason: string) {
  const rejected = reason.includes("held:rejected:");
  await alertOps(
    `[returns] AUTO-APPROVE NOT SETTLED — order ${label}`,
    [
      `The daily auto-approve run judged ${label} eligible and then could not pay it.`,
      `Reason: ${reason}`,
      rejected
        ? `Shopify REJECTED an effect, so that effect did not happen. Any other effect of the line already recorded done stays done and is never repeated — check the order's settlement operations.`
        : `This run dispatched nothing to Shopify (admission was refused). That says nothing about effects earlier runs may have recorded — check the order's settlement operations before assuming the customer received nothing.`,
      `The customer is still owed. This will keep failing every run until someone looks.`,
    ].join("\n")
  );
}
