import fs from "node:fs"; import { readCsv } from "./csv.mjs";
const [sheet, orders] = process.argv.slice(2);
const { rows } = readCsv(sheet);
const want = new Set(fs.readFileSync(orders, "utf8").split(/\s+/).filter(Boolean));
const by = {}; for (const r of rows) { if (!want.has(r.order_id)) continue; (by[r.order_id] ??= []).push(r); }
for (const [o, ls] of Object.entries(by)) { console.log("==", o); for (const r of ls) console.log("  ", Object.entries(r).filter(([k, v]) => v && !["order_id", "census_run_id", "skus"].includes(k)).map(([k, v]) => `${k}=${v}`).join(" ")); }
