/**
 * F4-4a §6 table — the one audited command per cutover refusal class
 * (lib/parcels/ops.ts). Dry run by default; --write to apply. Every command
 * names who ran it (--by) and, where it decides something, its --evidence.
 *
 *   sheet                 --out <file.csv> [--order <id>]
 *   decide                --file <edited sheet.csv> --by <name>
 *                         one decision per sheet parcel; NOTHING is recorded here
 *                         (F4 cutover B6, D1-A). In the pause the import phase
 *                         records them (cutover-registrations --phase import --write).
 *   record                [--order <id>] --write — AFTER the cutover only: every pending
 *                         decision through the live writer (language + stock holds)
 *   bind                  --file <edited sheet.csv> --by <name> — AFTER drizzle/0023:
 *                         the `notification` confirmation (Q4) and each `payment` — a
 *                         PaymentIntent or `free` — on a `submission` row (Q1/F4). Run
 *                         `sheet` again once the parcels are recorded: it then lists one
 *                         row per legacy submission, by id
 *   link                  --registration <id> --submission <id> --return <gid> --by --evidence
 *   dispose (a row)       --row <productsorder id> --disposition not-a-return|paid-outside|no-payment-decided --by --evidence
 *   dispose (a subject)   --order <id> --kind shopify_return|amphora_record|label --subject <id>
 *                         --disposition never-shipped|historical-settled|duplicate-record --by --evidence
 *   dispose-notification  --notification <notification_history id = its order id> --by --evidence
 *                         Rev 4 A7, after drizzle/0037: a mapped historical notification no
 *                         parcel can be bound to (postcondition l); a refusal exits 1
 *   allocate              --registration <id> --sku <sku> --rows <po,po>  (each row's whole quantity) --by --evidence
 *   awaiting-registration --registration <id> --by
 *   release-stale         --submission <id> --by
 *   release-failed        --submission <id> --by --evidence   (failed → cancelled; money stays a human decision)
 *   release-number        --order <id> --attempt <id> --by --evidence   (Q6: free a verified tracking number)
 *   resolve-shortfall     --shortfall <id> --by --evidence
 *   bind-shortfall        --shortfall <id> --registration <id> --by
 *   reissue               --registration <id> [--label <id>] [--locator <x> --carrier <x>] --by --evidence
 *   cancel                --registration <id> --by
 *   resolve-cancel        --command <id> --confirmed|--rejected --by --evidence   (an unknown Amphora cancel)
 *   resolve-investigation --investigation <id> --resolution settled|disposition:<id>|transferred:<id> --by --evidence
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/registration-ops.ts <command> ... [--write]
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values: v } = parseArgs({
    args: rest,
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
      resolution: { type: "string" },
      command: { type: "string" },
      confirmed: { type: "boolean" },
      rejected: { type: "boolean" },
    },
  });
  const ops = await import("@/lib/parcels/ops");
  const { systemTarget } = await import("@/lib/server/identity");
  const job = systemTarget("registration-ops");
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
      writeFileSync(need(v.out, "out"), await ops.sheet(v.order));
      result = `sheet written to ${v.out}`;
      break;
    case "decide":
      result = await ops.decide(job, readFileSync(need(v.file, "file"), "utf8"), by, write);
      break;
    case "record":
      // After the cutover only (final schema): inside the pause the import phase records.
      if (!write.write) throw new Error("record writes: pass --write (decide --file shows what a sheet would decide)");
      result = await ops.record(job, v.order);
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
      if (typeof result === "string" && result.startsWith("refused")) process.exitCode = 1;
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
      result = await ops.releaseStale({ submissionId: need(v.submission, "submission"), by }, staleSettler((id) => systemTarget(id, "registration-ops")), write);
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
      const released = await releaseTrackingNumber(systemTarget(order, "registration-ops"), attempt, by, evidence);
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
      const finish = registrationCancelFinisher((id) => systemTarget(id, "registration-ops"));
      result = await ops.cancelRegistration(job, { registrationId: need(v.registration, "registration"), by }, { ...cancelProviders, finish }, write);
      break;
    }
    case "resolve-cancel": {
      const verdict = v.confirmed ? "confirmed" : v.rejected ? "rejected" : null;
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
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  if (!write.write && command !== "sheet") console.log("(dry run — add --write to apply)");
  // R1-A7: a refused parcel is an unresolved required decision or binding —
  // the runbook's step aborts on it, so the command exits non-zero.
  const { unresolvedOf } = await import("@/lib/parcels/ops");
  const refused = unresolvedOf(result);
  if (refused.length > 0) {
    console.error(`${refused.length} parcel(s) refused: ${refused.join(", ")}`);
    process.exitCode = 1;
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((error) => {
    console.error(describeErrorWithStack(error));
    process.exit(1);
  });
