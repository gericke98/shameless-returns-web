// one read-only Shopify GraphQL query through the guard: node gq.mjs '<query>'
import fs from "node:fs"; import { createRequire } from "node:module";
const require = createRequire("/Users/santiagogerickeparga/Proyectos/1_Shameless/wt-f4-build/package.json");
const env = { ...require("dotenv").parse(fs.readFileSync(process.env.DOTENV_CONFIG_PATH)), ...process.env };
const r = await fetch(`${env.SHOPIFY_SHOP_URL.replace(/\/$/, "")}/admin/api/2025-01/graphql.json`, { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": env.SHOPIFY_ADMIN_TOKEN }, body: JSON.stringify({ query: process.argv[2] }) });
console.log(JSON.stringify(await r.json()));
