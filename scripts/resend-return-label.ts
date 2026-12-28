/**
 * Send a customer the stored label of one parcel REGISTRATION again, from the
 * terminal (F4-2 §4).
 *
 *   npx tsx --conditions=react-server scripts/resend-return-label.ts --registration <id> [--dry-run]
 *
 * `--conditions=react-server`: the label code lives in lib/server/, whose
 * modules start with `import "server-only"`, which resolves to an empty module
 * only under the react-server condition.
 *
 * Uses the PDF stored with that registration, so it costs nothing: no new
 * Correos shipment, no second charge, and the customer keeps the tracking
 * number the warehouse is already expecting. With no stored PDF it reports so
 * rather than registering a new parcel — a real, uncancellable shipment that
 * has to be a deliberate decision.
 *
 * Reads production credentials from .env. It emails a real customer.
 */
import { config } from "dotenv";
config({ path: ".env" });

import { parseArgs } from "node:util";
import { neon } from "@neondatabase/serverless";
import { describeErrorWithStack } from "@/lib/describeError";

async function main() {
  const { values } = parseArgs({
    options: { registration: { type: "string" }, "dry-run": { type: "boolean", default: false } },
  });
  const registrationId = values.registration;
  if (!registrationId) {
    console.error("Usage: npx tsx --conditions=react-server scripts/resend-return-label.ts --registration <id> [--dry-run]");
    process.exit(1);
  }

  const sql = neon(process.env.DATABASE_URL!, { fetchOptions: { cache: "no-store" } });

  const [reg]: any = await sql`
    select r.id, r.order_id, r.locator, o.order_number, o.email
      from parcel_registrations r join orders o on o.id = r.order_id
     where r.id = ${registrationId}`;
  if (!reg) {
    console.error(`${registrationId}: no such registration`);
    process.exit(1);
  }
  const labels: any = await sql`
    select tracking_number, created_at, length(pdf_base64) as bytes
      from return_labels where registration_id = ${registrationId} and order_id = ${reg.order_id}
     order by created_at desc, id desc`;
  if (labels.length === 0) {
    console.error(
      `${reg.order_number} / ${registrationId}: no stored label — registered before label storage, or Correos sent no PDF. ` +
        `Re-sending would mean registering a NEW parcel; do that deliberately, not from here.`
    );
    process.exit(1);
  }

  const latest = labels[0];
  console.log(
    `${reg.order_number} / registration ${registrationId} -> ${reg.email}\n` +
      `  label ${latest.tracking_number} (${latest.bytes} b64 chars, stored ${latest.created_at})` +
      (labels.length > 1 ? `\n  ${labels.length - 1} older label(s) on file; newest is sent` : "") +
      (latest.tracking_number !== reg.locator ? `\n  ⚠️  the registration's locator is ${reg.locator} — the stored label is a DIFFERENT number` : "")
  );
  if (values["dry-run"]) {
    console.log("  --dry-run: nothing sent");
    return;
  }

  // The operator selected this registration from our own database: that
  // selection is the credential, minted here (F1 spec §11, G2).
  const { systemTarget } = await import("../lib/server/identity");
  const { resendReturnLabel } = await import("../lib/server/shipping");
  const status = await resendReturnLabel(systemTarget(String(reg.order_id), "resend-return-label"), registrationId);
  console.log(status === 200 ? "  ✅ sent" : `  ❌ failed (${status})`);
}

main().catch((error) => {
  console.error(describeErrorWithStack(error));
  process.exit(1);
});
