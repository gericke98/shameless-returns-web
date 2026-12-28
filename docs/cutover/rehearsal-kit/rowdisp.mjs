// Builds a row-disposition decision file (lib/parcels/dispositions.ts) from a spec:
//   node rowdisp.mjs <spec.json> <out.json>
// spec: [{ po, disposition, rule, basis, extra?: {...} }]. Reads the published census run's
// row exactly as stored (class, admits, basis, cap, facts, persisted) and the row's ids from the branch.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const K = "/private/tmp/claude-501/s/099764932132/scratchpad/r7/kit";
const [specFile, outFile] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(specFile, "utf8"));
const ids = spec.map((s) => Number(s.po)).filter(Number.isInteger);
const q = `select coalesce(json_agg(json_build_object('po', p.id, 'order_id', p.order_id, 'ret', p.return_id, 'rli', p.return_line_item_id, 'qty', p.quantity,
  'run', c.run_id, 'class', c.class, 'admits', c.admits, 'basis', c.basis, 'cap', c.cap_cents, 'facts', c.facts, 'persisted', c.persisted_facts)), '[]')
  from productsorder p join residual_census c on c.productsorder_id = p.id
  join residual_census_runs r on r.id = c.run_id and r.state = 'published'
  where p.id = any(array[${ids.join(",") || "0"}]::int[])`;
const rows = JSON.parse(execFileSync(`${K}/psql.sh`, ["-At", "-c", q], { encoding: "utf8" }).trim());
const byPo = new Map(rows.map((r) => [r.po, r]));
const today = new Date().toISOString().slice(0, 10);
const out = [], missing = [];
for (const s of spec) {
  const r = byPo.get(Number(s.po));
  if (!r) { missing.push(s.po); continue; }
  out.push({
    decision_id: s.id || randomUUID(),
    target: { kind: "row", productsorder_id: r.po, order_id: r.order_id, shopify_return_gid: r.ret, return_line_item_gid: r.rli, quantity: r.qty },
    census_run_id: r.run,
    disposition: s.disposition,
    decided_by: s.status === "decision" ? "rehearsal-7 (applying docs/cutover/decisions/rows.csv)" : "rehearsal-7 rule (not a real decision: " + s.status + ")",
    decided_on: today,
    facts: { census: { class: r.class, admits: r.admits, basis: r.basis, cap_cents: r.cap, facts: r.facts, persisted: r.persisted }, basis: s.basis, ...(s.extra || {}) },
    note: `REHEARSAL 7 — ${s.rule}`,
  });
}
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(`${out.length} decisions written to ${outFile}; not in the published census: ${missing.join(",") || "none"}`);
