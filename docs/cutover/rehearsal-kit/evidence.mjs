// Rehearsal-7 step-1 evidence reader. READ ONLY: Shopify GraphQL queries, Amphora GETs, Stripe GETs (all through the guard).
//   node evidence.mjs <orders.txt (one Shopify order id per line)> <out.json> [--stripe-from <iso>]
import fs from "node:fs";
import { createRequire } from "node:module";
const W = "/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build";
const require = createRequire(W + "/package.json");
const env = { ...require("dotenv").parse(fs.readFileSync(process.env.DOTENV_CONFIG_PATH)), ...process.env };
const [inFile, outFile, ...rest] = process.argv.slice(2);
const stripeFrom = rest[0] === "--stripe-from" ? Math.floor(new Date(rest[1]).getTime() / 1000) : null;
const ids = fs.readFileSync(inFile, "utf8").split(/\s+/).filter(Boolean);
const shop = env.SHOPIFY_SHOP_URL.replace(/\/$/, "");
const gql = async (query, variables) => {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${shop}/admin/api/2025-01/graphql.json`, { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": env.SHOPIFY_ADMIN_TOKEN }, body: JSON.stringify({ query, variables }) });
    const j = await r.json();
    if (j.errors && JSON.stringify(j.errors).includes("THROTTLED")) { await new Promise((s) => setTimeout(s, 2000)); continue; }
    return j;
  }
  throw new Error("throttled");
};
const Q = `query($id: ID!) { order(id: $id) { id name createdAt displayFinancialStatus
  totalRefundedSet { shopMoney { amount currencyCode } }
  lineItems(first: 50) { nodes { id title variantTitle sku quantity variant { id } } }
  returns(first: 20) { nodes { id name status createdAt closedAt
    returnLineItems(first: 50) { nodes { id quantity ... on ReturnLineItem { fulfillmentLineItem { lineItem { id } } } } } } }
  refunds { id createdAt note totalRefundedSet { shopMoney { amount currencyCode } }
    refundLineItems(first: 50) { nodes { quantity restockType lineItem { id title variantTitle } subtotalSet { shopMoney { amount } } } }
    return { id name } transactions(first: 10) { nodes { kind status gateway amountSet { shopMoney { amount } } } } } } }`;
const amphBase = `${env.AMPHORA_COMPANY_API_URL || "https://api.amphoralogistics.com/prod-integrations-api"}/${env.AMPHORA_TENANT_ID}`;
const amph = async (name) => {
  const r = await fetch(`${amphBase}/returns?order_names=${encodeURIComponent(name)}`, { headers: { "x-api-key": env.AMPHORA_API_KEY } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const out = {};
for (const id of ids) {
  const s = await gql(Q, { id: `gid://shopify/Order/${id}` });
  const o = s.data?.order;
  out[id] = { shopify: o ?? s, amphora: o ? await amph(o.name) : null };
  process.stderr.write(`${id} ${o?.name ?? "?"}\n`);
}
if (stripeFrom) {
  const want = new Set(ids);
  const sessions = [];
  let after = null;
  for (;;) {
    const u = new URL("https://api.stripe.com/v1/checkout/sessions");
    u.searchParams.set("limit", "100"); u.searchParams.set("created[gte]", String(stripeFrom));
    if (after) u.searchParams.set("starting_after", after);
    const r = await fetch(u, { headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}` } });
    const j = await r.json();
    for (const x of j.data || []) sessions.push(x);
    if (!j.has_more) break;
    after = j.data.at(-1).id;
  }
  out.__stripe = { scanned: sessions.length, from: new Date(stripeFrom * 1000).toISOString(),
    matches: sessions.filter((x) => want.has(String(x.metadata?.id ?? ""))).map((x) => ({ id: x.id, order: x.metadata?.id, submission: x.metadata?.submission_id, status: x.status, payment_status: x.payment_status, amount_total: x.amount_total, payment_intent: x.payment_intent, created: new Date(x.created * 1000).toISOString() })) };
}
fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
console.log(`wrote ${Object.keys(out).length} entries to ${outFile}`);
