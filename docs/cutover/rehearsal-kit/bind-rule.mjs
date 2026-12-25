// Rehearsal rule RR-BIND: accept every suggestion; `free` only on a submission
// row whose order holds NO Stripe payment evidence (flagged for Santi).
import { readCsv, writeCsv } from "./csv.mjs";
import fs from "node:fs";
const [, , inFile, outFile, noStripeFile] = process.argv;
const { header, rows } = readCsv(inFile);
const noStripe = new Set(fs.readFileSync(noStripeFile, "utf8").trim().split("\n"));
const n = { payment: 0, free: 0, notification: 0, notifOrders: new Set(), freeList: [] };
for (const r of rows) {
  if (r.subject_kind === "submission" && !r.payment) {
    if (r.suggested_payment) { r.payment = r.suggested_payment; n.payment++; }
    else if (noStripe.has(r.order_id)) { r.payment = "free"; n.free++; n.freeList.push(`${r.order_id} ${r.subject_id}`); }
  }
  if (!r.notification && r.suggested_notification) { r.notification = r.suggested_notification; n.notification++; n.notifOrders.add(r.order_id); }
}
writeCsv(outFile, header, rows);
console.log(JSON.stringify({ payment: n.payment, free: n.free, notificationRows: n.notification, notificationOrders: n.notifOrders.size, freeList: n.freeList }, null, 1));
