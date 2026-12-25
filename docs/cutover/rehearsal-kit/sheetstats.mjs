import { readCsv } from "./csv.mjs";
const { header, rows } = readCsv(process.argv[2]);
console.log("header has suggestion_refused:", header.includes("suggestion_refused"), "cols", header.length);
const kinds = {}; for (const r of rows) kinds[r.subject_kind] = (kinds[r.subject_kind] || 0) + 1; console.log(kinds);
const subj = rows.filter(r => ["shopify_return","amphora_record","label"].includes(r.subject_kind));
const orders = new Map(); for (const r of subj) { if (!orders.has(r.order_id)) orders.set(r.order_id, []); orders.get(r.order_id).push(r); }
let sug = 0, refused = {}, ungrouped = 0;
for (const [o, ls] of orders) { if (ls.every(l => l.suggested_parcel)) sug++; else { ungrouped++; const why = ls.map(l => l.suggestion_refused).find(Boolean) || "(multi-subject, no suggestion)"; const k = why.replace(/:.*/, ""); refused[k] = (refused[k] || 0) + 1; } }
console.log("orders", orders.size, "suggested", sug, "ungrouped", ungrouped, refused);
const methods = {}; for (const [o, ls] of orders) if (ls.every(l => l.suggested_parcel)) { const m = ls[0].method; methods[m] = (methods[m] || 0) + 1; } console.log("suggested methods", methods);
