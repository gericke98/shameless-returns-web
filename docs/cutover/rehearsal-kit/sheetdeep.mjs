import { readCsv } from "./csv.mjs";
const { rows } = readCsv(process.argv[2]);
const byO = new Map(); for (const r of rows) { if (!byO.has(r.order_id)) byO.set(r.order_id, []); byO.get(r.order_id).push(r); }
const tally = {};
for (const [o, ls] of byO) {
  const subj = ls.filter(l => ["shopify_return","amphora_record","label"].includes(l.subject_kind));
  if (subj.length && subj.every(l => l.suggested_parcel)) continue;
  const why = (subj.map(l => l.suggestion_refused).find(Boolean) || "multi").replace(/:.*/, "");
  if (why !== process.argv[3]) continue;
  const rets = subj.filter(l => l.subject_kind === "shopify_return");
  const rowl = ls.filter(l => l.subject_kind === "row");
  for (const ret of rets) {
    const rr = rowl.filter(x => x.return_gid === ret.subject_id);
    const st = rr.length === 0 ? "norows" : rr.every(x => x.row_state === "refunded" || x.row_state === "done") ? "settled" : "unsettled";
    const res = rr.map(x => x.residual.split(":")[0]).filter(Boolean).sort().join("+") || "-";
    const k = `${ret.shopify_status} ${st} residual=${res}`; tally[k] = (tally[k] || 0) + 1;
  }
}
console.log(tally);
