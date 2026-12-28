/**
 * Pickup-point notices, the operator's side (plan docs/superpowers/plans/
 * 2026-12-20-pickup-point-mac-reader.md §8). Dry by default; --write applies.
 *
 *   go live (sets the boundary; parcels shipped before it are never read):
 *     ... scripts/pickup-admin.ts policy --open-from 2026-12-06T00:00:00Z --by <name> [--write]   (set once)
 *   standing approval (Santi, 21 Dec 2026: emails go out from the template with no approval by id):
 *     ... scripts/pickup-admin.ts standing --by <name> [--write]        grant (recorded: who, when)
 *     ... scripts/pickup-admin.ts standing --revoke --by <name> [--write]   new versions wait for approval by id again
 *   see what is waiting:
 *     ... scripts/pickup-admin.ts list
 *   approve named emails (only `proposed` ones move; a superseded id does nothing):
 *     ... scripts/pickup-admin.ts approve --ids <id,id> --by <name> [--write]
 *   resolve a review (CTT read by hand, an uncertain send, a changed reference):
 *     ... scripts/pickup-admin.ts review --id <id> --disposition collected|returned|customer_told|no_action|reopen \
 *           --evidence "<what you saw>" --by <name> [--write]
 *
 *   npx tsx --conditions=react-server --tsconfig tsconfig.scripts.json scripts/pickup-admin.ts <verb> ...
 */
import "dotenv/config";
import { parseArgs } from "node:util";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "open-from": { type: "string" },
      ids: { type: "string" },
      id: { type: "string" },
      disposition: { type: "string" },
      evidence: { type: "string" },
      by: { type: "string" },
      revoke: { type: "boolean", default: false },
      write: { type: "boolean", default: false },
    },
  });
  const verb = positionals[0];
  const store = await import("@/lib/server/pickupStore");
  const { readQuery } = await import("@/db/drizzle");
  const { sql } = await import("drizzle-orm");
  const { adminVisible } = await import("@/lib/pickup/proposalStates");
  const { openReview } = await import("@/lib/pickup/selections");
  // Its write capability, minted here (F1 spec §11): the operator running it.
  const { systemTarget } = await import("@/lib/server/identity");
  const job = systemTarget("pickup-admin");
  const by = values.by?.trim();

  if (verb === "list") {
    const p = await readQuery(sql`
      SELECT p.id, p.state, e.purpose, o.order_name, p.recipient, p.send_on, p.content->>'deadline' AS deadline,
             p.content->'point'->>'name' AS shop
        FROM pickup_proposals p JOIN pickup_entitlements e ON e.id = p.entitlement_id
        JOIN outbound_orders o ON o.amphora_order_id = e.amphora_order_id
       WHERE ${adminVisible(sql`p`)} ORDER BY p.created_at DESC LIMIT 100`);
    console.table(p.rows);
    const r = await readQuery(sql`
      SELECT r.id, r.reason, o.order_name, o.carrier, r.detail FROM parcel_reviews r
        JOIN outbound_orders o USING (amphora_order_id) WHERE ${openReview(sql`r`)} ORDER BY r.opened_at`);
    console.table(r.rows);
    return;
  }
  if (!by) throw new Error("--by <name> is required for every change");
  if (verb === "policy") {
    const from = values["open-from"] ? new Date(values["open-from"]) : null;
    if (!from || Number.isNaN(from.getTime())) throw new Error("--open-from <ISO instant> is required");
    console.log(`policy: open_from=${from.toISOString()} by=${by} (kept if already set)`);
    if (values.write) await store.setPolicy(job, by, from);
  } else if (verb === "standing") {
    console.log(values.revoke ? `standing approval: revoke (by ${by})` : `standing approval: grant (by ${by})`);
    if (values.write && values.revoke) console.log(`revoked: ${(await store.revokeStandingApproval(job, by)) ?? "(none in force)"}`);
    else if (values.write) {
      const id = await store.grantStandingApproval(job, by);
      if (!id) throw new Error("no pickup_policy row: set the policy first");
      console.log(`in force: ${id}`);
    }
  } else if (verb === "approve") {
    const ids = (values.ids ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!ids.length) throw new Error("--ids <id,id> is required");
    if (values.write) console.log(`approved: ${(await store.approveProposals(job, ids, by)).join(", ") || "(none: not proposed)"}`);
    else console.log(`would approve: ${ids.join(", ")}`);
  } else if (verb === "review") {
    const d = values.disposition as any;
    if (!values.id || !["collected", "returned", "customer_told", "no_action", "reopen"].includes(d)) {
      throw new Error("--id and --disposition collected|returned|customer_told|no_action|reopen are required");
    }
    if (!values.evidence?.trim()) throw new Error("--evidence is required");
    if (values.write) console.log(`resolved: ${await store.resolveReview(job, values.id, by, d, values.evidence)}`);
    else console.log(`would resolve ${values.id} as ${d}`);
  } else {
    throw new Error("verb: list | policy | standing | approve | review");
  }
  if (!values.write) console.log("DRY: nothing written. Pass --write.");
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exitCode = 1;
});
