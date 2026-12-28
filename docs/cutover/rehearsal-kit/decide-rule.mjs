// Rehearsal-7 decide rule. NOT repo code; every decision it writes says "REHEARSAL 7".
// Groups only by reviewed stable ids; leaves unresolved placements undecided (r4 plan, "Not built").
//   node decide-rule.mjs <sheet.csv> <outdir>
// Writes: sheet-edited.csv, disp-1.json (returns, no-shopify-return records, rows), obs.json,
// disp-2.json (physical dispositions that depend on disp-1), rules.json (counts), blocked.txt.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readCsv, writeCsv } from "./csv.mjs";
const K = "/private/tmp/claude-501/s/099764932132/scratchpad/r7/kit";
const [sheetFile, outDir] = process.argv.slice(2);
const { header, rows } = readCsv(sheetFile);
const today = "2026-12-26";
const psqlJson = (q) => JSON.parse(execFileSync(`${K}/psql.sh`, ["-At", "-c", `select coalesce(json_agg(t), '[]') from (${q}) t`], { encoding: "utf8", maxBuffer: 1 << 28 }).trim());

// ---- facts from the branch (persisted data only) ----
const RUN = psqlJson(`select id from residual_census_runs where state='published'`)[0].id;
const evidence = new Map(psqlJson(`select order_id, subject_kind, subject_id, payload from cutover_evidence where subject_kind in ('shopify_return','amphora_record','label')`).map((e) => [`${e.subject_kind}|${e.subject_id}`, e]));
const labelNo = new Map(psqlJson(`select id::text id, tracking_number from return_labels`).map((l) => [l.id, l.tracking_number]));
const reads = new Map();
for (const r of psqlJson(`select distinct on (subject_kind, subject_id) id, order_id, subject_kind, subject_id, locator, read_status, payload from carrier_observations where source='correos' order by subject_kind, subject_id, read_at desc`))
  reads.set(`${r.subject_kind}|${r.subject_id}`, r);
const census = new Map(psqlJson(`select productsorder_id po, class, admits, reason from residual_census where run_id='${RUN}'`).map((c) => [String(c.po), c]));
const ordersByName = new Map(psqlJson(`select id, order_number from orders`).map((o) => [o.order_number, o.id]));
const nameOf = new Map([...ordersByName].map(([n, id]) => [id, n]));
const canon = (s) => (s || "").toUpperCase().replace(/[^A-Z0-9]/g, "") || null;
const eventsOf = (read) => {
  const p = read?.payload; const ev = Array.isArray(p) && Array.isArray(p[0]?.eventos) ? p[0].eventos : [];
  return ev.map((e) => `${e.desTextoResumen} ${e.fecEvento} ${e.horEvento}`.trim());
};

// ---- Santi's recorded decisions ----
const d1 = readCsv(`${K}/d1-dispositions.csv`).rows; // Q1 A / Q4 A (20 Dec), ids fixed then
const D1_RETURN = new Map(d1.map((r) => [r.shopify_return_gid, r.return_decision_id]));
const D1_ROW = new Map(d1.map((r) => [r.productsorder_id, r.row_decision_id]));
// Rehearsal 7: every row decision comes from the committed file (no fallback rule).
const DEC = "/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build/docs/cutover/decisions";
const ROWS = new Map(); // po -> {disposition, rule, basis, status, extra, id}
for (const r of readCsv(`${DEC}/rows.csv`).rows) ROWS.set(r.productsorder_id, { disposition: r.disposition, rule: `${r.basis}: ${r.evidence}`, basis: r.basis, status: r.status, extra: r.outside_payment ? { outside_payment: r.outside_payment } : undefined, id: r.decision_id });
const undecidedUnsettled = [...census.entries()].filter(([po, c]) => /^unsettled/.test(c.reason || "") && !ROWS.has(po)).map(([po]) => po);
// Subject decisions (dispose / parcel) from the committed file, keyed by kind|id.
const SUBJ_DEC = new Map(readCsv(`${DEC}/subjects.csv`).rows.map((r) => [`${r.subject_kind}|${r.subject_id}`, r]));
const NO_SHOPIFY_RETURN = {
  "#311556": "Santi F-R5-1 (24 Dec): Amphora exchange CHN 178945693996891936 FINISHED 16 Oct — paid outside (exchange done)",
  "#311904": "Santi F-R5-1 (24 Dec): received, refunded in Shopify EUR 59.00 on 2 Dec — paid outside",
  "#312108": "Santi F-R5-1 (24 Dec): received, refunded in Shopify EUR 50.15 on 6 Nov — paid outside",
};

// ---- per order ----
const byOrder = new Map();
for (const r of rows) { if (!byOrder.has(r.order_id)) byOrder.set(r.order_id, []); byOrder.get(r.order_id).push(r); }
const SUBJ = new Set(["shopify_return", "amphora_record", "label"]);
const count = {}; const bump = (k, n = 1) => (count[k] = (count[k] || 0) + n);
const disp1 = [], disp2 = [], obs = [], blocked = [];
const parcelOf = new Map(); // line key → {parcel, method, amphora, label, decision_id}
const keyOf = (l) => `${l.subject_kind}|${l.subject_id}`;
const reviewed = (l) => evidence.get(keyOf(l))?.payload;
const decision = (kind, l, disposition, rule, facts = {}, extra = {}) => ({
  decision_id: extra.id || randomUUID(),
  target: kind === "shopify_return" ? { kind, order_id: l.order_id, subject_id: l.subject_id } : { kind, order_id: l.order_id, subject_id: l.subject_id, carried_returns: extra.carried || [] },
  disposition, decided_by: extra.by || "rehearsal-7 rule (not a real decision)", decided_on: today, facts, note: `REHEARSAL 7 — ${rule}`,
});
const rowsOfReturn = (ls, gid) => ls.filter((x) => x.subject_kind === "row" && x.return_gid === gid);
const settled = (rr) => rr.length > 0 && rr.every((x) => x.row_state === "refunded" || x.row_state === "done");
const admits = (rr) => rr.some((x) => x.residual.startsWith("admits") && !ROWS.has(x.subject_id));
const allDecided = (rr) => rr.length > 0 && rr.every((x) => x.row_state === "refunded" || x.row_state === "done" || ROWS.has(x.subject_id));
const anyNoPayment = (rr) => rr.some((x) => ROWS.get(x.subject_id)?.disposition === "no-payment-decided");
const group = (orderId, lines, method, rule) => {
  const amph = lines.find((l) => l.subject_kind === "amphora_record");
  const lab = lines.find((l) => l.subject_kind === "label");
  const id = lines.map((l) => l.decision_id).find(Boolean) || randomUUID();
  for (const l of lines) parcelOf.set(keyOf(l), { parcel: `${orderId}-r7`, method, amphora: amph ? (reviewed(amph)?.id ?? amph.amphora_return_id) : "", label: lab ? lab.subject_id : "", decision_id: id });
  bump(rule);
};
const ownerLane = (ls) => {
  const rr = ls.filter((x) => x.subject_kind === "row");
  const owners = new Set(rr.map((x) => x.owner_method).filter(Boolean));
  if (rr.length === 0 || owners.size !== 1 || rr.some((x) => !x.owner_method || x.owner_method.includes(" "))) return "";
  const m = [...owners][0].split(":").pop();
  return ["SELF", "AMPHORA", "CORREOS"].includes(m) ? m : "";
};
const physMethod = (lines, ls) => ownerLane(ls) || (lines.some((l) => l.subject_kind === "amphora_record") ? "AMPHORA" : lines.some((l) => l.subject_kind === "label") ? "CORREOS" : "");
const numberOfLine = (l) => (l.subject_kind === "label" ? canon(labelNo.get(l.subject_id)) : canon(reviewed(l)?.carrier_number));
const carrierOfLine = (l) => (l.subject_kind === "label" ? "CORREOS" : canon(reviewed(l)?.carrier));
// A person's observation interpreting a matched Correos read (rehearsal rule RR-OBS: the event words, read by the agent as the person).
const correosOutcome = (read) => {
  const ev = eventsOf(read).map((e) => e.toLowerCase());
  if (!read || read.read_status !== "matched" || ev.length === 0) return null;
  if (ev.some((e) => e.startsWith("entregado"))) return "delivered";
  if (ev.every((e) => e.startsWith("prerregistrado"))) return "not-shipped";
  if (ev.some((e) => e.startsWith("admitido"))) return "shipped";
  return null;
};
const physicalByRead = (ls, l, carriedReturnsClosed, rule) => {
  const read = reads.get(keyOf(l));
  const outcome = correosOutcome(read);
  const number = numberOfLine(l);
  if (!outcome || !number || carrierOfLine(l) !== "CORREOS") return false;
  const disposition = outcome === "not-shipped" ? "never-shipped" : "closed-return-parcel";
  if (disposition === "closed-return-parcel" && !carriedReturnsClosed.ok) return false;
  if (disposition === "never-shipped" && l.subject_kind === "amphora_record" && (reviewed(l)?.items || []).some((i) => Number(i.quantity_received) > 0)) return false;
  const o = { id: randomUUID(), order_id: l.order_id, subject_kind: l.subject_kind, subject_id: l.subject_id, locator: number, carrier: "CORREOS", outcome, events: eventsOf(read), observed_by: "rehearsal-7 agent (RR-OBS, not a real observation)", observed_at: new Date().toISOString(), basis: "interprets-read", based_on: read.id };
  obs.push(o); bump("RR-OBS observation interpreting a matched Correos read: " + outcome);
  disp2.push(decision(l.subject_kind, l, disposition, rule, { reviewed: reviewed(l), carrier_observation_id: o.id }, { carried: carriedReturnsClosed.gids }));
  bump(rule + " → " + disposition);
  return true;
};

for (const [orderId, ls] of byOrder) {
  const name = nameOf.get(orderId) || orderId;
  const subj = ls.filter((l) => SUBJ.has(l.subject_kind));
  if (subj.length === 0) continue;
  const rets = subj.filter((l) => l.subject_kind === "shopify_return");
  const phys = subj.filter((l) => l.subject_kind !== "shopify_return");
  const done = new Set(); // subjects placed by this rule
  const block = (l, why) => { blocked.push(`${name}\t${orderId}\t${l.subject_kind}:${l.subject_id}\t${why}`); bump("BLOCKED: " + why.replace(/ \(.*$/, "")); };

  // Rehearsal 7: explicit subject decisions from docs/cutover/decisions/subjects.csv come first.
  const explicit = subj.filter((l) => SUBJ_DEC.has(keyOf(l)));
  const explicitClosed = [];
  const parcels = new Map();
  for (const l of explicit) {
    const d = SUBJ_DEC.get(keyOf(l));
    const by = d.status === "decision" ? "rehearsal-7 (applying the committed decision file subjects.csv)" : `rehearsal-7 stand-in (${d.status}, not a real decision)`;
    if (d.decision === "parcel") { if (!parcels.has(d.parcel)) parcels.set(d.parcel, { method: d.method, id: d.decision_id, lines: [] }); parcels.get(d.parcel).lines.push(l); }
    else if (l.subject_kind === "shopify_return") {
      disp1.push(decision("shopify_return", l, d.disposition, `${d.basis}: ${d.evidence}`, d.disposition === "closed-without-refund" ? { captured_status: "CLOSED" } : {}, { id: d.decision_id, by }));
      if (d.disposition === "closed-without-refund") explicitClosed.push(l.subject_id);
      bump(`FILE ${d.basis} ${d.disposition} (return)`);
    } else {
      const carried = d.carried_returns ? d.carried_returns.split(" ") : [];
      const facts = { reviewed: reviewed(l) };
      if (d.disposition === "closed-return-parcel" || d.disposition === "never-shipped") {
        const o = { id: randomUUID(), order_id: l.order_id, subject_kind: l.subject_kind, subject_id: l.subject_id, locator: numberOfLine(l), carrier: carrierOfLine(l), outcome: d.disposition === "never-shipped" ? "not-shipped" : "aged-out",
          events: [`Amphora record ${l.subject_id}: ${reviewed(l)?.internal_status}, carrier ${reviewed(l)?.carrier} ${reviewed(l)?.carrier_number}, quantity_received 0 for every item (captured)`], observed_by: "rehearsal-7 STAND-IN (not a real observation: Santi/a person must observe the carrier's own tracking)", observed_at: new Date().toISOString(), basis: "independent", ref: "stand-in for the rehearsal only; decisions/subjects.csv status " + d.status };
        obs.push(o); facts.carrier_observation_id = o.id; bump("STAND-IN observation (" + d.status + ")");
      }
      disp2.push(decision(l.subject_kind, l, d.disposition, `${d.basis}: ${d.evidence}`, facts, { id: d.decision_id, by, carried }));
      bump(`FILE ${d.basis} ${d.disposition} (${l.subject_kind})`);
    }
  }
  for (const [key, p] of parcels) { for (const l of p.lines) parcelOf.set(keyOf(l), { parcel: key, method: p.method, amphora: (p.lines.find((x) => x.subject_kind === "amphora_record") ? reviewed(p.lines.find((x) => x.subject_kind === "amphora_record"))?.id : ""), label: p.lines.find((x) => x.subject_kind === "label")?.subject_id || "", decision_id: p.id }); bump("FILE parcel (pairing-from-records)"); }
  if (explicit.length === subj.length) continue;
  if (explicit.length) { for (const l of explicit) done.add(keyOf(l)); }
  // Santi S2 = A (#314165): ONE AMPHORA parcel carrying R1 and R2 and SHP 13626176438598.
  if (name === "#314165") { group(orderId, subj, "AMPHORA", "SANTI S2=A #314165 one AMPHORA parcel (R1+R2+SHP)"); continue; }
  // Santi F-R5-1: Amphora record on an order with no Shopify return.
  if (NO_SHOPIFY_RETURN[name]) {
    for (const l of phys) disp1.push(decision(l.subject_kind, l, "no-shopify-return", "Santi F-R5-1", { reviewed: reviewed(l), resolution: NO_SHOPIFY_RETURN[name] }, { by: "rehearsal-7 (applying Santi's recorded decision)" }));
    bump("SANTI F-R5-1 no-shopify-return", phys.length); continue;
  }
  const d1Here = rets.filter((l) => D1_RETURN.has(l.subject_id));
  // Accept the sheet's suggestion (decide's own planning accepted it when printed), unless a D1 return is on the order.
  if (explicit.length === 0 && subj.every((l) => l.suggested_parcel) && d1Here.length === 0) {
    for (const l of subj) parcelOf.set(keyOf(l), { parcel: l.suggested_parcel, method: l.method, amphora: l.amphora_return_id, label: l.label_id, decision_id: l.decision_id });
    bump("RR-ACCEPT sheet suggestion accepted (" + (subj[0].method || "?") + ")"); continue;
  }
  // 1. returns set aside by a recorded decision or by their own status with no rows
  const closedReturns = [...explicitClosed];
  for (const l of rets.filter((x) => !done.has(keyOf(x)))) {
    const rr = rowsOfReturn(ls, l.subject_id);
    if (D1_RETURN.has(l.subject_id)) {
      if (l.shopify_status !== "CLOSED") { block(l, `D1 return not CLOSED (${l.shopify_status})`); done.add(keyOf(l)); continue; }
      disp1.push(decision("shopify_return", l, "closed-without-refund", "Santi Q1 A (20 Dec): D1 return closed without refund", { d1: true, captured_status: "CLOSED" }, { id: D1_RETURN.get(l.subject_id), by: "rehearsal-7 (applying Santi's recorded decision)" }));
      closedReturns.push(l.subject_id); done.add(keyOf(l)); bump("SANTI Q1A closed-without-refund (D1 36)"); continue;
    }
    if (rr.length === 0 && l.shopify_status === "DECLINED") { disp1.push(decision("shopify_return", l, "declined-request", "RR-DECL DECLINED request with no local row", {})); done.add(keyOf(l)); bump("RR-DECL declined-request (DECLINED, no rows)"); continue; }
    if (rr.length === 0 && l.shopify_status === "CANCELED") { disp1.push(decision("shopify_return", l, "never-shipped", "RR-CANC CANCELED request with no local row (no 'cancelled' value exists)", {})); done.add(keyOf(l)); bump("RR-CANC never-shipped (CANCELED, no rows)"); continue; }
    if (l.shopify_status === "CLOSED" && rr.length > 0 && allDecided(rr) && !admits(rr) && phys.length === 0 && rr.some((x) => ROWS.has(x.subject_id))) {
      if (anyNoPayment(rr)) {
        disp1.push(decision("shopify_return", l, "closed-without-refund", "Santi's rule (24-26 Dec): CLOSED return whose rows all carry a recorded decision (rows.csv), one at least no-payment", { captured_status: "CLOSED" }, { by: "rehearsal-7 (applying the committed decision files)" }));
        closedReturns.push(l.subject_id); done.add(keyOf(l)); bump("DECIDED closed-without-refund (CLOSED, rows decided, a no-payment row)"); continue;
      }
      disp1.push(decision("shopify_return", l, "historical-settled", "CLOSED return whose rows are settled or paid outside (rows.csv)", {}, { by: "rehearsal-7 (applying the committed decision files)" }));
      done.add(keyOf(l)); bump("DECIDED historical-settled (CLOSED, rows settled or paid-outside)"); continue;
    }
  }
  const restR = rets.filter((l) => !done.has(keyOf(l)));
  let restP = phys.filter((l) => !done.has(keyOf(l)));
  // Santi: #310761 UPS observation (independent), no payment: the record retires as closed-return-parcel.
  if (name === "#310761") {
    for (const l of restP) {
      const o = { id: randomUUID(), order_id: orderId, subject_kind: l.subject_kind, subject_id: l.subject_id, locator: numberOfLine(l), carrier: "UPS", outcome: "aged-out",
        events: ["UPS public tracking 23 Dec 2026: 'número no válido / aún no activo' (never scanned or aged out); Amphora quantity_received 0"], observed_by: "rehearsal-7 (Santi's recorded UPS check of 23 Dec)", observed_at: "2026-12-23T18:55:00Z", basis: "independent", ref: "ups.com tracking 1Z3EF3229111791266, screenshot ups-1Z3EF3229111791266-2026-12-23.jpg (scratchpad, since wiped)" };
      obs.push(o); bump("SANTI #310761 UPS observation (aged-out: outcome word is a rehearsal reading)");
      disp2.push(decision(l.subject_kind, l, "closed-return-parcel", "Santi #310761: UPS observation, no payment", { reviewed: reviewed(l), carrier_observation_id: o.id }, { carried: closedReturns }));
      bump("SANTI #310761 closed-return-parcel");
    }
    continue;
  }
  // 2. what remains
  if (restR.length === 0) {
    for (const l of restP) {
      if (!physicalByRead(ls, l, { ok: closedReturns.length > 0, gids: closedReturns }, "RR-PHYS physical subject of returns closed by Santi")) block(l, "physical subject with no supporting carrier evidence (needs a person's observation)");
    }
    continue;
  }
  if (restR.length === 1) {
    const r = restR[0]; const rr = rowsOfReturn(ls, r.subject_id);
    const recs = restP.filter((l) => l.subject_kind === "amphora_record"), labs = restP.filter((l) => l.subject_kind === "label");
    if (restP.length === 0) {
      if (ownerLane(ls)) { group(orderId, [r], ownerLane(ls), "RR-GROUP single return, owner lane"); continue; }
      if (settled(rr) && !admits(rr)) { disp1.push(decision("shopify_return", r, "historical-settled", "RR-HS every row settled, no method, nothing admitted", {})); bump("RR-HS historical-settled (return, rows settled)"); continue; }
      if (rr.length === 0 && r.shopify_status === "CLOSED") { disp1.push(decision("shopify_return", r, "historical-settled", "RR-NOROWS CLOSED return with no local row", {})); bump("RR-NOROWS historical-settled (CLOSED, no rows)"); continue; }
      block(r, rr.length === 0 ? `no rows, status ${r.shopify_status}` : admits(rr) ? "rows admit a payment (Santi decides the payment first)" : `unsettled rows, return ${r.shopify_status} (D1: settle or close before cutover)`);
      continue;
    }
    // pair by carrier number: the numbered physical subjects sharing one canonical number travel together
    const numbered = restP.filter((l) => numberOfLine(l));
    const nums = new Map();
    for (const l of numbered) nums.set(numberOfLine(l), [...(nums.get(numberOfLine(l)) || []), l]);
    const groupsN = [...nums.values()];
    const okShape = (g) => g.filter((x) => x.subject_kind === "amphora_record").length <= 1 && g.filter((x) => x.subject_kind === "label").length <= 1;
    let main = null;
    if (groupsN.length === 1 && okShape(groupsN[0])) main = groupsN[0];
    else if (groupsN.length === 0 && okShape(restP)) main = restP;
    else if (groupsN.length === 2 && numbered.length === 2 && recs.length === 1 && labs.length === 1 && carrierOfLine(recs[0]) !== "CORREOS") main = [labs[0]];
    else if (groupsN.filter((g) => g.length >= 2).length === 1 && okShape(groupsN.find((g) => g.length >= 2))) main = groupsN.find((g) => g.length >= 2);
    if (!main) { for (const l of [r, ...restP]) block(l, "several physical subjects, no reviewed pairing (operator places them)"); continue; }
    const method = main.some((l) => l.subject_kind === "label") && !main.some((l) => l.subject_kind === "amphora_record") ? (ownerLane(ls) || "CORREOS")
      : main.some((l) => l.subject_kind === "amphora_record" && carrierOfLine(l) === "CORREOS") && main.some((l) => l.subject_kind === "label") ? "CORREOS" : physMethod(main, ls);
    group(orderId, [r, ...main], method, "RR-GROUP one return + its physical subjects (sheet's own lane rule)");
    for (const l of restP.filter((x) => !main.includes(x))) {
      const num = numberOfLine(l);
      if (l.subject_kind === "amphora_record" && !num) { block(l, "Amphora record with no carrier number (S1 = B: blocks until evidence is recorded by hand)"); continue; }
      if (settled(rr) && !admits(rr)) { disp2.push(decision(l.subject_kind, l, "historical-settled", "RR-HS-PHYS extra physical subject; every row of its return settled", { reviewed: reviewed(l) }, { carried: [r.subject_id] })); bump("RR-HS-PHYS historical-settled (extra physical subject, rows settled)"); continue; }
      block(l, "extra physical subject on an unsettled return");
    }
    continue;
  }
  // several returns remain
  if (restP.length === 0) {
    for (const r of restR) {
      const rr = rowsOfReturn(ls, r.subject_id);
      if (settled(rr) && !admits(rr)) { disp1.push(decision("shopify_return", r, "historical-settled", "RR-HS every row settled (multi-return order, no physical subject)", {})); bump("RR-HS historical-settled (return, rows settled)"); continue; }
      if (rr.length === 0 && r.shopify_status === "CLOSED") { disp1.push(decision("shopify_return", r, "historical-settled", "RR-NOROWS CLOSED return with no local row", {})); bump("RR-NOROWS historical-settled (CLOSED, no rows)"); continue; }
      block(r, rr.length === 0 ? `no rows, status ${r.shopify_status}` : admits(rr) ? "rows admit a payment (Santi decides the payment first)" : `unsettled rows, return ${r.shopify_status} (D1: settle or close before cutover)`);
    }
    continue;
  }
  for (const l of [...restR, ...restP]) block(l, "several returns and physical subjects, no reviewed pairing (operator places them)");
}

// ---- rows ----
const rowSpec = [...ROWS.entries()].map(([po, s]) => ({ po, ...s }));
fs.writeFileSync(`${outDir}/undecided-unsettled.txt`, undecidedUnsettled.join("\n") + "\n");
bump("UNSETTLED census rows with no decision (left undecided)", undecidedUnsettled.length);
fs.writeFileSync(`${outDir}/rowspec.json`, JSON.stringify(rowSpec, null, 2));
bump("ROW dispositions planned", rowSpec.length);

// ---- edited sheet ----
const edited = rows.map((r) => {
  if (!SUBJ.has(r.subject_kind)) return r;
  const p = parcelOf.get(keyOf(r));
  return p ? { ...r, parcel: p.parcel, method: p.method, amphora_return_id: p.amphora, label_id: p.label, decision_id: p.decision_id } : { ...r, parcel: "" };
});
writeCsv(`${outDir}/sheet-edited.csv`, header, edited);
fs.writeFileSync(`${outDir}/disp-1.json`, JSON.stringify(disp1, null, 2));
fs.writeFileSync(`${outDir}/disp-2.json`, JSON.stringify(disp2, null, 2));
fs.writeFileSync(`${outDir}/obs.json`, JSON.stringify(obs, null, 2));
fs.writeFileSync(`${outDir}/blocked.txt`, blocked.join("\n") + "\n");
fs.writeFileSync(`${outDir}/rules.json`, JSON.stringify(count, null, 2));
console.log(JSON.stringify(count, null, 2));
console.log(`disp-1 ${disp1.length}, obs ${obs.length}, disp-2 ${disp2.length}, blocked subjects ${blocked.length}, parcels ${new Set([...parcelOf.values()].map((p) => p.decision_id)).size}`);
