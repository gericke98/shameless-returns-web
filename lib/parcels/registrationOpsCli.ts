// The argv contract and dispatch of scripts/registration-ops.ts (R1 round 2:
// the runbook's commands run through THIS parser in the tests — the script is
// a thin wrapper that prints and exits). Usage: the script's header.
//
// Returns the command's typed result, what it prints, and its exit code: 1
// when any typed outcome carries a refusal (lib/parcels/ops.ts unresolvedOf).
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { SystemTarget, VerifiedOrderId } from "@/lib/server/identity";

/** The entry point's mint (lib/server/identity.ts), passed in: a job's target, and an order id verified for that job. */
export type EntryMint = { (job: string): SystemTarget; (id: string, job: string): VerifiedOrderId };

export type CliRun = { result: unknown; lines: string[]; errors: string[]; exitCode: 0 | 1 };

/**
 * `mint` is the entry point's identity mint (rule 4, tests/actionBoundary.test.ts:
 * an identity is minted only at an entry point — the script passes its
 * mint; nothing here mints one).
 */
export async function runRegistrationOps(argv: readonly string[], mint: EntryMint): Promise<CliRun> {
  const [command, ...rest] = argv;
  const lines: string[] = [];
  const errors: string[] = [];
  let exitCode: 0 | 1 = 0;
  const { values: v } = parseArgs({
    args: [...rest],
    options: {
      write: { type: "boolean", default: false },
      by: { type: "string" },
      evidence: { type: "string" },
      out: { type: "string" },
      file: { type: "string" },
      order: { type: "string" },
      registration: { type: "string" },
      submission: { type: "string" },
      attempt: { type: "string" },
      return: { type: "string" },
      row: { type: "string" },
      kind: { type: "string" },
      subject: { type: "string" },
      disposition: { type: "string" },
      sku: { type: "string" },
      rows: { type: "string" },
      shortfall: { type: "string" },
      label: { type: "string" },
      locator: { type: "string" },
      carrier: { type: "string" },
      investigation: { type: "string" },
      notification: { type: "string" },
      stage: { type: "string" },
      resolution: { type: "string" },
      command: { type: "string" },
      confirmed: { type: "boolean" },
      rejected: { type: "boolean" },
    },
  });
  const ops = await import("@/lib/parcels/ops");
  const job = mint("registration-ops");
  const write = { write: v.write ?? false };
  const by = v.by ?? "";
  const evidence = v.evidence ?? "";
  const need = (x: string | undefined, name: string) => {
    if (!x) throw new Error(`${command}: --${name} is required`);
    return x;
  };
  let result: unknown;
  switch (command) {
    case "sheet":
      {
        const stage = need(v.stage, "stage");
        if (!(ops.SHEET_STAGES as readonly string[]).includes(stage)) throw new Error(`sheet: --stage must be one of ${ops.SHEET_STAGES.join(", ")}`);
        writeFileSync(need(v.out, "out"), await ops.sheet({ stage: stage as (typeof ops.SHEET_STAGES)[number], order: v.order }));
      }
      result = `sheet written to ${v.out}`;
      break;
    case "decide":
      result = await ops.decide(job, readFileSync(need(v.file, "file"), "utf8"), by, write);
      break;
    case "record":
      // After the cutover only (final schema): inside the pause the import phase records.
      if (!write.write) throw new Error("record writes: pass --write (decide --file shows what a sheet would decide)");
      // Rev 5 R5-1: the pricing inputs, read once for this run by the entry point.
      result = await ops.record(job, await (await import("@/lib/parcels/providers")).loadLegacyDeps(), v.order);
      break;
    case "bind":
      result = await ops.bind(job, readFileSync(need(v.file, "file"), "utf8"), by, write);
      break;
    case "link":
      result = await ops.link(job, { registrationId: need(v.registration, "registration"), submissionId: need(v.submission, "submission"), shopifyReturnId: need(v.return, "return"), by, evidence }, write);
      break;
    case "dispose":
      result = v.row
        ? await ops.disposeRow(job, { productsorderId: Number(v.row), disposition: need(v.disposition, "disposition"), by, evidence }, write)
        : await ops.disposeSubject(job, { orderId: need(v.order, "order"), kind: need(v.kind, "kind"), subjectId: need(v.subject, "subject"), disposition: need(v.disposition, "disposition"), by, evidence }, write);
      break;
    case "dispose-notification":
      result = await ops.disposeNotification(job, { notificationId: need(v.notification, "notification"), by, evidence }, write);
      break;
    case "allocate":
      result = await ops.allocate(job, {
        registrationId: need(v.registration, "registration"),
        sku: need(v.sku, "sku"),
        rows: need(v.rows, "rows").split(",").map((po) => {
          if (!/^[1-9]\d*$/.test(po)) throw new Error(`--rows: "${po}" is not a productsorder id`);
          return Number(po);
        }),
        by,
        evidence,
      }, write);
      break;
    case "awaiting-registration":
      result = await ops.awaitingRegistration(job, { registrationId: need(v.registration, "registration"), by }, write);
      break;
    case "release-stale": {
      const { staleSettler } = await import("@/lib/parcels/providers");
      result = await ops.releaseStale({ submissionId: need(v.submission, "submission"), by }, staleSettler((id) => mint(id, "registration-ops")), write);
      break;
    }
    case "release-failed":
      result = await ops.releaseFailed(job, { submissionId: need(v.submission, "submission"), by, evidence }, write);
      break;
    case "release-number": {
      if (!by || !evidence) throw new Error("release-number: --by and --evidence are required");
      const order = need(v.order, "order");
      const attempt = need(v.attempt, "attempt");
      if (!write.write) {
        result = `would release the number held by attempt ${attempt} of order ${order}`;
        break;
      }
      const { releaseTrackingNumber } = await import("@/lib/selfTracking");
      const released = await releaseTrackingNumber(mint(order, "registration-ops"), attempt, by, evidence);
      result = released ? `released the number of attempt ${attempt}` : `refused: attempt ${attempt} holds no number of order ${order}`;
      break;
    }
    case "resolve-shortfall":
      result = await ops.resolveShortfall(job, { shortfallId: need(v.shortfall, "shortfall"), by, evidence }, write);
      break;
    case "bind-shortfall":
      result = await ops.bindShortfall(job, { shortfallId: need(v.shortfall, "shortfall"), registrationId: need(v.registration, "registration"), by }, write);
      break;
    case "reissue":
      result = await ops.reissue(job, { registrationId: need(v.registration, "registration"), labelId: v.label ? Number(v.label) : null, locator: v.locator ?? null, carrier: v.carrier ?? null, by, evidence }, write);
      break;
    case "cancel": {
      const { cancelProviders, registrationCancelFinisher } = await import("@/lib/parcels/providers");
      const finish = registrationCancelFinisher((id) => mint(id, "registration-ops"));
      result = await ops.cancelRegistration(job, { registrationId: need(v.registration, "registration"), by }, { ...cancelProviders, finish }, write);
      break;
    }
    case "resolve-cancel": {
      // The operator's verdict flags (--confirmed / --rejected), the same pair
      // every resolve-* command takes; not productsorder's mirror column.
      const { confirmed: saidConfirmed, rejected: saidRejected } = v;
      const verdict = saidConfirmed ? "confirmed" : saidRejected ? "rejected" : null;
      if (!verdict) throw new Error("resolve-cancel takes --confirmed or --rejected");
      result = await ops.resolveCancel(job, { commandId: need(v.command, "command"), verdict, by, evidence: evidence ?? "" }, write);
      break;
    }
    case "resolve-investigation":
      result = await ops.resolveInvestigation(job, { investigationId: need(v.investigation, "investigation"), resolution: need(v.resolution, "resolution"), by, evidence }, write);
      break;
    default:
      throw new Error(`unknown command "${command ?? ""}" — see the header of scripts/registration-ops.ts`);
  }
  lines.push(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  if (!write.write && command !== "sheet") lines.push("(dry run — add --write to apply)");
  // R1-A7: a refused parcel is an unresolved required decision or binding —
  // the runbook's step aborts on it, so the command exits non-zero.
  const { unresolvedOf } = await import("@/lib/parcels/ops");
  const refused = unresolvedOf(result);
  if (refused.length > 0) {
    errors.push(`${refused.length} refusal(s): ${refused.join("; ")}`);
    exitCode = 1;
  }

  return { result, lines, errors, exitCode };
}
