// Builds the committed decision files (docs/cutover/decisions/) from the evidence read on 26 Dec 2026.
// Stable ids: productsorder ids, Shopify return GIDs, Amphora record ids, label ids, order ids. Each decision_id is
// minted ONCE here and kept: a re-run keeps every id already in the file. No customer names, emails or addresses.
//   node mkdecisions.mjs <outdir>
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readCsv, writeCsv } from "./csv.mjs";
const K = "/private/tmp/claude-501/s/099764932132/scratchpad/r7/kit";
const R6 = "/private/tmp/claude-501/s/099764932132/scratchpad/r6/out";
const [out] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const psqlJson = (q) => JSON.parse(execFileSync(`${K}/psql.sh`, ["-At", "-c", `select coalesce(json_agg(t), '[]') from (${q}) t`], { encoding: "utf8" }).trim());
const prior = (f, key) => (fs.existsSync(`${out}/${f}`) ? new Map(readCsv(`${out}/${f}`).rows.map((r) => [key(r), r.decision_id])) : new Map());

// ---------------- rows ----------------
const R = []; // { po, disposition, outside_payment, status, basis, evidence }
const add = (po, disposition, basis, evidence, outside = "", status = "decision") => R.push({ po: Number(po), disposition, outside_payment: outside, status, basis, evidence });
// (a) Santi 23 Dec (F-B8R3-4): the 53 old items, as rehearsal 6 applied them (r6 rowspec basis santi-53).
const r6spec = JSON.parse(fs.readFileSync(`${R6}/decide/rowspec.json`, "utf8"));
for (const s of r6spec.filter((x) => x.basis === "santi-53")) {
  if (s.po === "1083") add(1083, "paid-outside", "santi-2026-12-23", "#311618 refunded EUR 52.24 on 30 Nov in Shopify, settled by hand", "gid://shopify/Refund/1192310571334");
  else if (s.po === "1189") add(1189, "paid-outside", "santi-2026-12-24", "#312201 refunded by hand with the return fee (amount confirmed in chat)", "gid://shopify/Refund/1206829154630");
  else add(s.po, "no-payment-decided", "santi-2026-12-23", "Santi 23 Dec: close the 53 old items, no payment (F-B8R3-4)");
}
// (b) F-R5-1 (Santi 24 Dec)
add(981, "paid-outside", "santi-F-R5-1", "#311208 L received 24 Aug and refunded 28 Sep (EUR 55.00)", "gid://shopify/Refund/1178011369798");
add(1114, "paid-outside", "santi-F-R5-1", "#311800 Zelda received 16 Sep, refunded 29 Sep (EUR 42.00)", "gid://shopify/Refund/1178284949830");
// (c) Rehearsal-6 residuals (Santi 25-26 Dec): 22 unpaid, 31 swap
const PAID_OUT = {
  941: ["gid://shopify/Refund/1178759725382", "#311148 refunded 1 Oct (EUR 74.00 for 941+942), parcel lost by Correos"],
  942: ["gid://shopify/Refund/1178759725382", "#311148 refunded 1 Oct (EUR 74.00 for 941+942), parcel lost by Correos"],
  944: ["gid://shopify/Refund/1183664406854", "#310797 refunded 28 Oct (EUR 109.60 for 944+945); Amphora received both 21 Sep"],
  945: ["gid://shopify/Refund/1183664406854", "#310797 refunded 28 Oct (EUR 109.60 for 944+945); Amphora received both 21 Sep"],
  946: ["gid://shopify/Refund/1178520617286", "#311201 gift card converted to EUR 37.30 card refund 30 Sep"],
  1074: ["gid://shopify/Refund/1176504009030", "#311811 line refunded EUR 43.16 on 20 Sep; Amphora received 16 Sep"],
  1129: ["gid://shopify/Refund/1177015812422", "#311926 gift card converted to EUR 51.05 card refund 23 Sep; Amphora received 16 Sep"],
  1203: ["gid://shopify/Refund/1190961774918", "#312239 full refund 24 Nov (EUR 58.50)"],
};
for (const line of fs.readFileSync(`${K}/../i53.txt`, "utf8").trim().split("\n")) {
  const [po, , cls, cap] = line.split(" ");
  if (PAID_OUT[po]) add(po, "paid-outside", "santi-2026-12-26-residuals", PAID_OUT[po][1], PAID_OUT[po][0]);
  else if (cls === "unpaid") add(po, "no-payment-decided", "santi-2026-12-26-residuals", `not received: no Amphora receipt, no Shopify refund (checked live 26 Dec); cap ${cap} cents`);
  else add(po, "no-payment-decided", "santi-2026-12-26-residuals", `swap row (exchange price difference), no payment; cap ${cap} cents`);
}
// (d) Rehearsal-6 rule D1=B (29 rows), re-decided under Santi's rule from live evidence (26 Dec)
const CLOSED29_ROWS = [268, 333, 344, 363, 367, 379, 384, 385, 392, 405, 424, 425, 414, 518, 519, 620, 577, 581, 596, 622, 659, 663, 1218];
const LINE_REFUND = { 363: "1106927223110", 367: "1110211199302", 379: "1110211297606", 384: "1110134227270", 405: "1113469714758", 414: "1115756855622", 518: "1123653321030", 519: "1124319527238", 577: "1126646907206", 581: "1128857272646", 663: "1140296384838", 990: "1174493626694" };
for (const po of [...CLOSED29_ROWS, 990]) {
  if (LINE_REFUND[po]) add(po, "paid-outside", "rule-paid-in-shopify", "the line is refunded in Shopify (live 26 Dec)", `gid://shopify/Refund/${LINE_REFUND[po]}`);
  else add(po, "no-payment-decided", "santi-2026-12-26-closed29", "its return is one of the 29 Santi closed without refund on 26 Dec; no Shopify refund, no Amphora receipt");
}
for (const po of [949, 1135, 1136, 1181]) add(po, "no-payment-decided", "rule-not-received", "OPEN return in a live AMPHORA parcel, Amphora quantity_received 0 for every item (live 26 Dec): not received, so no payment now — if it is ever received it is received-unpaid (Decisions for Santi)");
add(1059, "no-payment-decided", "rule-pending-correos", "#311723 credit row, no gift card id, no Shopify refund, no Amphora record; CORREOS label 41 PQAZXT9800005930128110S: received only if Correos shows it delivered (step-08 read decides)", "", "rehearsal-only");
// (e) Rehearsal-6 rule RR-H (33 settled rows with an unresolved reconciliation op)
const H = {
  paid: { 318: "paid more than once: Refund/1103164670278 + GiftCard/1305621791046", 383: "paid more than once: Refund/1112949293382 + GiftCard/1306378469702", 418: "paid more than once: Refund/1116711977286 + GiftCard/1306747601222", 683: "paid more than once: Refund/1145680462150 + GiftCard/1309103751494", 931: "paid more than once: Refund/1169158668614 + GiftCard/1310509957446",
    813: "gift card GiftCard/1310642667846 issued (named by 3 lines)", 921: "gift card GiftCard/1310642667846 issued (named by 3 lines)",
    407: "exchange order Order/12457781887302 exists (customer mismatch recorded)", 450: "exchange line paid by Refund/1124326408518", 451: "exchange line paid by Refund/1124326277446", 471: "2 exchange orders contain variant 46943269880134", 472: "2 exchange orders contain variant 46943269880134", 750: "exchange: gift card GiftCard/1310642700614 issued", 793: "exchange line paid by Refund/1163812241734", 1101: "exchange order Order/13363460014406 holds 2 lines of the variant", 1102: "exchange order Order/13363460014406 holds 2 lines of the variant",
    1224: "Refund/1184174211398 issued (transaction pending at capture)", 426: "Refund/1128391115078 moved money", 558: "Refund/1125681889606 moved money", 560: "Refund/1125326225734 moved money", 570: "Refunds 1127609106758 + 1127920435526 moved money", 1154: "Refund/1177935413574 moved money" },
  unproven: [347, 368, 369, 411, 481, 698, 708, 773, 816, 835, 940],
};
for (const [po, ev] of Object.entries(H.paid)) add(po, "no-payment-decided", "rule-already-paid", `settled row, payment evidence: ${ev}; nothing more to pay`);
for (const po of H.unproven) add(po, "no-payment-decided", "rr-h-unproven", "credit row marked refunded by staff, no gift card id recorded: payment unproven (Decisions for Santi)", "", "rehearsal-only");

const ids = R.map((r) => r.po);
const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
if (dup.length) throw new Error(`duplicate rows: ${dup}`);
const meta = new Map(psqlJson(`select p.id, p.order_id, o.order_number, p.return_id from productsorder p join orders o on o.id = p.order_id where p.id = any(array[${ids.join(",")}])`).map((x) => [x.id, x]));
const missing = ids.filter((x) => !meta.has(x));
if (missing.length) throw new Error(`rows not found: ${missing}`);
const priorRows = prior("rows.csv", (r) => r.productsorder_id);
const D1_ROW = new Map(readCsv(`${K}/d1-dispositions.csv`).rows.map((r) => [r.productsorder_id, r.row_decision_id]));
const rowsOut = R.map((r) => ({ productsorder_id: r.po, order_id: meta.get(r.po).order_id, order_name: meta.get(r.po).order_number, shopify_return_gid: meta.get(r.po).return_id, disposition: r.disposition, outside_payment: r.outside_payment, status: r.status, basis: r.basis, evidence: r.evidence, decision_id: priorRows.get(String(r.po)) || D1_ROW.get(String(r.po)) || randomUUID() }));
const notCovered = [...D1_ROW.keys()].filter((po) => !ids.includes(Number(po)));
console.log("D1 rows not in rows.csv:", notCovered.join(",") || "none");
writeCsv(`${out}/rows.csv`, ["productsorder_id", "order_id", "order_name", "shopify_return_gid", "disposition", "outside_payment", "status", "basis", "evidence", "decision_id"], rowsOut);

// ---------------- subjects ----------------
const S = [];
const sub = (order_id, order_name, subject_kind, subject_id, decision, extra) => S.push({ order_id, order_name, subject_kind, subject_id, decision, disposition: "", carried_returns: "", parcel: "", method: "", status: "decision", basis: "", evidence: "", ...extra });
for (const line of fs.readFileSync(`${K}/../closed29.tsv`, "utf8").trim().split("\n")) {
  const [name, oid, gid] = line.split("\t");
  sub(oid, name, "shopify_return", gid, "dispose", { disposition: "closed-without-refund", basis: "santi-2026-12-26-closed29", evidence: "closed without refund in Shopify on 26 Dec (returnClose, no refund); status CLOSED live 26 Dec" });
}
// #36886: the SHP record carries both returns (its items are both returns' SKUs); closing it needs a person's carrier observation
sub("12413064249670", "#36886", "amphora_record", "SHP 12413064249670", "dispose", { disposition: "closed-return-parcel", carried_returns: "gid://shopify/Return/44685885766 gid://shopify/Return/44685918534", status: "for-santi-observation", basis: "pairing-from-records", evidence: "Amphora SHP items 20252004 (R1) + 20250604 (R2); CAI 080370000050847078 TRAVELLING since 8 Nov 2025, quantity_received 0 for both; needs a person's observation of the CAI tracking (aged-out) before it can close" });
// S1=B (Santi 24 Dec) resolved: SHP shadows with no carrier number, every row of their return already paid
const S1 = [
  ["13261306265926", "#311523", "SHP 13261306265926", "gid://shopify/Return/57563447622", "row 1017 refunded EUR 34.50 (Refund/1173278490950, 5 Sep); SHP PENDING, nothing received; the return travelled with CORREOS label 27"],
  ["13293034340678", "#311886", "SHP 13293034340678", "gid://shopify/Return/58556776774", "rows 1123-1126 refunded 20-22 Sep (Refunds 1176476680518, 1176476713286, 1176776212806, 1176776245574); goods received in RET 178907833656954688 (label 67)"],
  ["13306109919558", "#311977", "SHP 13306109919558", "gid://shopify/Return/58475938118", "row 1128 exchanged: exchange order #312144 (Order/13384504017222) FULFILLED, amphora_delivered; goods received in RET 178898373275808800 (label 62)"],
  ["13468171927878", "#312495", "SHP 13468171927878", "gid://shopify/Return/61338747206", "rows 1259-1261 refunded 9 Nov via PayPal (Refunds 1185880834374, 1185880899910, 1185880965446); goods received in RET 179329022819682656"],
];
for (const [oid, name, rec, ret, ev] of S1) sub(oid, name, "amphora_record", rec, "dispose", { disposition: "historical-settled", carried_returns: ret, basis: "s1-every-row-paid", evidence: ev });
// #313322: pairing by carrier number (records)
sub("13586756698438", "#313322", "shopify_return", "gid://shopify/Return/63071191366", "dispose", { disposition: "declined-request", basis: "fact-declined", evidence: "R1 DECLINED in Shopify, no row" });
for (const [kind, id] of [["shopify_return", "gid://shopify/Return/63469060422"], ["amphora_record", "SHP 13586756698438"], ["label", "199"]])
  sub("13586756698438", "#313322", kind, id, "parcel", { parcel: "13586756698438-A", method: "CORREOS", basis: "pairing-from-records", evidence: "R2 (Jade, row 1619) + SHP + label 199 share PQAZXT9800007540128110Z; received 4 Dec; paid by hand Refund/1196314755398 EUR 17.80 (14 Dec)" });
for (const [kind, id] of [["shopify_return", "gid://shopify/Return/64681214278"], ["amphora_record", "RET 179753581883117280"], ["label", "262"]])
  sub("13586756698438", "#313322", kind, id, "parcel", { parcel: "13586756698438-B", method: "CORREOS", basis: "pairing-from-records", evidence: "R3 (Mad Choco, row 1618) + RET (external_id = submission ab3d72e4) + label 262 share PQAZXT9800008170128110Z; received 23 Dec; refunded Refund/1204866744646 EUR 57.95" });
// #312246 (13411730325830): manifest mismatch — the Shopify return holds a line no row carries
const MM = "R1 has 2 lines; the customer selected only row 1197 (row 1196 changed=false, confirmed=false, no return_id), but our app's returnCreate on 5 Oct put both lines in R1 and Amphora SHP lists both SKUs; Amphora received 20252901 (row 1197, exchanged: #312633 Order/13500190458182 FULFILLED) and 0 of 20240800 (row 1196): the over-declared line was never sent and never paid -> no payment (rule)";
sub("13411730325830", "#312246", "shopify_return", "gid://shopify/Return/59904655686", "dispose", { disposition: "historical-settled", basis: "manifest-mismatch-root-cause", evidence: MM });
sub("13411730325830", "#312246", "amphora_record", "SHP 13411730325830", "dispose", { disposition: "historical-settled", carried_returns: "gid://shopify/Return/59904655686", basis: "manifest-mismatch-root-cause", evidence: "carried R1 whose only row (1197) is settled; " + "label 87 / PQAZXT9800006390128110Q" });
sub("13411730325830", "#312246", "label", "87", "dispose", { disposition: "historical-settled", carried_returns: "gid://shopify/Return/59904655686", basis: "manifest-mismatch-root-cause", evidence: "same parcel as SHP 13411730325830 (PQAZXT9800006390128110Q)" });
const priorSub = prior("subjects.csv", (r) => `${r.subject_kind}|${r.subject_id}`);
const priorParcel = new Map(fs.existsSync(`${out}/subjects.csv`) ? readCsv(`${out}/subjects.csv`).rows.filter((r) => r.parcel).map((r) => [r.parcel, r.decision_id]) : []);
const parcelIds = new Map();
for (const s of S) {
  if (s.parcel) { if (!parcelIds.has(s.parcel)) parcelIds.set(s.parcel, priorParcel.get(s.parcel) || randomUUID()); s.decision_id = parcelIds.get(s.parcel); }
  else s.decision_id = priorSub.get(`${s.subject_kind}|${s.subject_id}`) || randomUUID();
}
writeCsv(`${out}/subjects.csv`, ["order_id", "order_name", "subject_kind", "subject_id", "decision", "disposition", "carried_returns", "parcel", "method", "status", "basis", "evidence", "decision_id"], S);

// ---------------- payments (item 6) ----------------
const FREE = [["13377770291526", "#312116", "b5d04d89-8d22-4178-944b-afc2f90c929b"], ["13397227012422", "#312195", "9898b74d-1de7-49d8-b81f-c75c5cf1602c"], ["13443297476934", "#312385", "aff52459-7250-442a-85e1-67b182278490"], ["13446409716038", "#312396", "f03e0383-5649-4efb-a7be-7908ec330362"], ["13449772630342", "#312406", "892d641c-2669-408a-8c2c-4bd7f44b20a1"], ["13452166594886", "#312417", "a298eba6-de79-4604-a070-b728a7143f54"], ["13453806960966", "#312424", "f8408f16-41bc-483c-b853-58c3a7c632bf"], ["13459098698054", "#312447", "c2f9b86b-194c-4591-9bba-686ea78c8455"], ["13468684157254", "#312506", "59105486-3423-48b7-987f-af0326b87355"], ["13469151691078", "#312512", "9d48ce5d-6aa6-4699-ad7e-64086612a6bc"]];
writeCsv(`${out}/payments.csv`, ["order_id", "order_name", "submission_id", "payment", "status", "evidence"], FREE.map(([o, n, s]) => ({ order_id: o, order_name: n, submission_id: s, payment: "free", status: "decision", evidence: "no Stripe checkout session names this order (all 103 sessions created since 25 Oct listed, read 26 Dec); submission has no stripe_session_id or PaymentIntent; stripe_charge_cents 0 (the fee was deducted from the payout, not charged)" })));

console.log(JSON.stringify({ rows: rowsOut.length, rowsByBasis: rowsOut.reduce((a, r) => ((a[`${r.basis}/${r.disposition}/${r.status}`] = (a[`${r.basis}/${r.disposition}/${r.status}`] || 0) + 1), a), {}), subjects: S.length, payments: FREE.length }, null, 1));
