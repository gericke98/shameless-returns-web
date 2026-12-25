import { readCsv } from "./csv.mjs";
const { rows } = readCsv(process.argv[2]);
const [ , , , want, status, settle] = process.argv;
const byO = new Map(); for (const r of rows) { if (!byO.has(r.order_id)) byO.set(r.order_id, []); byO.get(r.order_id).push(r); }
for (const [o, ls] of byO) {
  const subj = ls.filter(l => ["shopify_return","amphora_record","label"].includes(l.subject_kind));
  if (subj.length && subj.every(l => l.suggested_parcel)) continue;
  const why = (subj.map(l => l.suggestion_refused).find(Boolean) || "multi").replace(/:.*/, "");
  if (want !== "*" && why !== want) continue;
  const rowl = ls.filter(l => l.subject_kind === "row");
  for (const ret of subj.filter(l => l.subject_kind === "shopify_return")) {
    const rr = rowl.filter(x => x.return_gid === ret.subject_id);
    const st = rr.length === 0 ? "norows" : rr.every(x => x.row_state === "refunded" || x.row_state === "done") ? "settled" : "unsettled";
    if (status !== "*" && ret.shopify_status !== status) continue; if (settle !== "*" && st !== settle) continue;
    console.log(o, ret.subject_id.replace("gid://shopify/Return/",""), ret.shopify_status, st, rr.map(x => `${x.subject_id}:${x.row_state}:${x.residual}:${x.owner_method}`).join(" "));
  }
}
