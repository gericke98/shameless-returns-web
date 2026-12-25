// Guard self-test: each allowed and refused class. Run through run.sh (GUARD_STEP=selftest).
// Prints one line per case: EXPECT / GOT. Exit 1 if any case deviates.
import { createRequire } from "node:module";
import https from "node:https";
import { request as esmRequest } from "node:https";
import tls from "node:tls";
import fs from "node:fs";
const W = "/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build";
const require = createRequire(W + "/package.json");
const dotenv = require("dotenv");
const env = { ...dotenv.parse(fs.readFileSync(process.env.DOTENV_CONFIG_PATH)), ...process.env };
const { neon } = require("@neondatabase/serverless");
const axios = require("axios");
const S = "/private/tmp/claude-501/s/342033753647/scratchpad";
const shop = env.SHOPIFY_SHOP_URL.replace(/\/$/, "");
const results = [];
async function tcase(name, expect, fn) {
  let got, detail = "";
  try { const r = await fn(); got = "reached"; detail = String(r ?? "").slice(0, 80); }
  catch (e) {
    const m = String(e?.message || e);
    if (/GUARD REFUSED/.test(m) || /GUARD REFUSED/.test(String(e?.cause?.message || ""))) { got = "refused"; detail = m.slice(0, 100); }
    else { got = "reached"; detail = `error after send: ${m.slice(0, 80)}`; }
  }
  const ok = got === expect;
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}\t${name}\texpect=${expect}\tgot=${got}\t${detail}`);
}
const correosAuth = "Basic " + Buffer.from(`${env.USERNAME_CORREOS}:${env.PASSWORD_CORREOS}`).toString("base64");
const correosUrl = "https://localizador.correos.es/canonico/eventos_envio_servicio_auth/PQAZXT9800008250128110J?codIdioma=ES&indUltEvento=S";
const amphoraBase = `${env.AMPHORA_COMPANY_API_URL || "https://api.amphoralogistics.com/prod-integrations-api"}/${env.AMPHORA_TENANT_ID}`;
const amph = { headers: { "x-api-key": env.AMPHORA_API_KEY } };

// ---- allowed ----
await tcase("neon branch query", "reached", async () => (await neon(fs.readFileSync(`${S}/r6/branch.url`, "utf8").trim())`select 1 as one`)[0].one);
await tcase("shopify graphql query (fetch)", "reached", async () => {
  const r = await fetch(`${shop}/admin/api/2025-01/graphql.json`, { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": env.SHOPIFY_ADMIN_TOKEN }, body: JSON.stringify({ query: "{ shop { name } }" }) });
  return `${r.status} ${(await r.text()).slice(0, 40)}`;
});
await tcase("stripe GET (axios)", "reached", async () => (await axios.get("https://api.stripe.com/v1/payment_intents?limit=1", { headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}` } })).status);
await tcase("amphora GET (axios)", "reached", async () => (await axios.get(`${amphoraBase}/returns?order_names=313014`, amph)).status);
process.env.GUARD_ALLOW_CORREOS = "1";
await tcase("correos authenticated localizador GET, carrier step", "reached", async () => (await axios.get(correosUrl, { headers: { Authorization: correosAuth } })).status);
// ---- refused ----
await tcase("correos GET unauthenticated, carrier step", "refused", async () => (await axios.get(correosUrl)).status);
process.env.GUARD_ALLOW_CORREOS = "0";
await tcase("correos GET outside carrier step", "refused", async () => (await axios.get(correosUrl, { headers: { Authorization: correosAuth } })).status);
await tcase("correos POST preregistro", "refused", async () => (await axios.post("https://preregistroenvios.correos.es/preregistroenvios", "<x/>")).status);
await tcase("neon production endpoint", "refused", async () => (await neon(fs.readFileSync(`${S}/prod.url`, "utf8").trim())`select 1`)[0]);
await tcase("neon other endpoint", "refused", async () => (await neon("postgresql://u:p@ep-shy-frost-a2itp9jk.eu-central-1.aws.neon.tech/x?sslmode=require")`select 1`)[0]);
await tcase("shopify graphql mutation (fetch)", "refused", async () => (await fetch(`${shop}/admin/api/2025-01/graphql.json`, { method: "POST", headers: { "X-Shopify-Access-Token": "x" }, body: JSON.stringify({ query: "mutation { returnClose(id:\"gid://shopify/Return/1\") { userErrors { message } } }" }) })).status);
await tcase("shopify graphql mutation (axios/https)", "refused", async () => (await axios.post(`${shop}/admin/api/2025-01/graphql.json`, { query: "mutation M { x }" }, { headers: { "X-Shopify-Access-Token": "x" } })).status);
await tcase("shopify REST GET", "refused", async () => (await fetch(`${shop}/admin/api/2024-04/orders.json?limit=1`, { headers: { "X-Shopify-Access-Token": "x" } })).status);
await tcase("stripe POST (refund)", "refused", async () => (await axios.post("https://api.stripe.com/v1/refunds", "payment_intent=pi_x", { headers: { Authorization: "Bearer x" } })).status);
await tcase("stripe POST (fetch)", "refused", async () => (await fetch("https://api.stripe.com/v1/refunds", { method: "POST", body: "payment_intent=pi_x" })).status);
await tcase("amphora POST", "refused", async () => (await axios.post(`${amphoraBase}/returns`, {}, amph)).status);
await tcase("amphora PATCH approve", "refused", async () => (await axios.patch(`${amphoraBase}/returns/1/approve`, {}, amph)).status);
await tcase("amphora PUT", "refused", async () => (await axios.put(`${amphoraBase}/returns/1`, {}, amph)).status);
await tcase("amphora DELETE", "refused", async () => (await axios.delete(`${amphoraBase}/returns/1`, amph)).status);
await tcase("postmark POST (axios)", "refused", async () => (await axios.post("https://api.postmarkapp.com/email", {})).status);
await tcase("postmark POST (ESM named https.request)", "refused", async () => new Promise((res, rej) => { try { const r = esmRequest("https://api.postmarkapp.com/email", { method: "POST" }, (x) => res(x.statusCode)); r.on("error", rej); r.end("{}"); } catch (e) { rej(e); } }));
await tcase("vercel API GET", "refused", async () => (await fetch("https://api.vercel.com/v9/projects")).status);
await tcase("other host GET (17track)", "refused", async () => (await fetch("https://api.17track.net/track/v2.4/gettrackinfo")).status);
await tcase("https.get other host (CJS object)", "refused", async () => new Promise((res, rej) => { try { https.get("https://example.com/", (x) => res(x.statusCode)).on("error", rej); } catch (e) { rej(e); } }));
await tcase("raw tls.connect backstop (example.com)", "refused", async () => new Promise((res, rej) => { try { const s = tls.connect(443, "example.com", () => { s.destroy(); res("connected"); }); s.on("error", rej); } catch (e) { rej(e); } }));
const failed = results.filter((x) => !x).length;
console.log(`SELFTEST ${failed === 0 ? "PASS" : "FAIL"}: ${results.length - failed}/${results.length}`);
process.exit(failed === 0 ? 0 : 1);
