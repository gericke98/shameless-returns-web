// Rehearsal-7 bind rule, from the committed decision files and the records:
//  payment: a suggested_payment (ONE legacy submission, ONE Stripe payment read) is copied; `free` only for a
//           submission listed in docs/cutover/decisions/payments.csv (item 6, Stripe-checked). Nothing else.
//  notification: the order's history key goes to the ONE recorded parcel whose carrier number (canonical) equals the
//           order's recorded locator — the number the legacy notifications tracked (item 7). A suggested_notification is
//           the same parcel when the order is one parcel, and is taken first (the sheet's own suggestion). No match, or several: left for a person (listed).
//   node bind-rule.mjs <sheet.csv> <out.csv> <history.json>
import fs from "node:fs";
import { readCsv, writeCsv } from "./csv.mjs";
const DEC = "/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build/docs/cutover/decisions";
const [inFile, outFile, histFile] = process.argv.slice(2);
const { header, rows } = readCsv(inFile);
const free = new Map(readCsv(`${DEC}/payments.csv`).rows.filter((r) => r.payment === "free").map((r) => [r.submission_id, r.order_id]));
const hist = new Map(JSON.parse(fs.readFileSync(histFile, "utf8")).map((h) => [String(h.order_id), h]));
const canon = (s) => (s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const n = { suggestedPayment: 0, free: 0, freeListed: free.size, freeNotOnSheet: [], unboundSubmissions: [], notifBySuggestion: 0, notifByLocator: 0, notifOrders: [], notifLeft: [] };
const seenFree = new Set();
for (const r of rows) {
  if (r.subject_kind !== "submission" || r.payment) continue;
  if (r.suggested_payment) { r.payment = r.suggested_payment; n.suggestedPayment++; }
  else if (free.get(r.subject_id) === r.order_id) { r.payment = "free"; n.free++; seenFree.add(r.subject_id); }
  else n.unboundSubmissions.push(`${r.order_id} ${r.subject_id}`);
}
n.freeNotOnSheet = [...free.keys()].filter((s) => !seenFree.has(s) && !rows.some((r) => r.subject_id === s && r.payment === "free"));
const byOrder = new Map();
for (const r of rows) { if (!byOrder.has(r.order_id)) byOrder.set(r.order_id, []); byOrder.get(r.order_id).push(r); }
for (const [orderId, ls] of byOrder) {
  const h = hist.get(orderId);
  if (!h || h.registration_id || h.disposed || ls.some((r) => r.notification)) continue;
  const recorded = ls.filter((r) => r.parcel && /^registration:/.test(r.recorded || ""));
  const parcels = [...new Set(recorded.map((r) => r.parcel))];
  if (parcels.length === 0) continue; // no live parcel: unbindable at notification-dispositions
  const orderLoc = canon(ls.find((r) => r.order_locator)?.order_locator);
  const suggestedParcels = parcels.filter((p) => recorded.some((r) => r.parcel === p && r.suggested_notification === h.key));
  const matching = suggestedParcels.length === 1 ? suggestedParcels : parcels.filter((p) => orderLoc && recorded.some((r) => r.parcel === p && (r.subject_kind === "label" || r.subject_kind === "amphora_record") && canon(r.locator) === orderLoc));
  if (matching.length !== 1) { n.notifLeft.push(`${orderId} key=${h.key} parcels=${parcels.length} matching=${matching.length} order_locator=${orderLoc || "-"}`); continue; }
  const suggested = ls.some((r) => r.suggested_notification === h.key && r.parcel === matching[0]);
  for (const r of ls) if (r.parcel === matching[0] && r.subject_kind !== "submission") r.notification = h.key;
  if (suggested) n.notifBySuggestion++; else n.notifByLocator++;
  n.notifOrders.push(`${orderId} ${h.key} -> ${matching[0]}${suggested ? "" : " (locator match, no sheet suggestion)"}`);
}
writeCsv(outFile, header, rows);
console.log(JSON.stringify({ ...n, notifOrders: n.notifOrders.length, notifByLocatorList: n.notifOrders.filter((x) => x.includes("locator match")) }, null, 1));
